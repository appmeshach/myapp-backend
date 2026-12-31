'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),{PassThrough}=require('node:stream'),{spawnSync}=require('node:child_process');
const e=require('./stage-c-github-evidence-r2.cjs'),legacy=require('./stage-c-github-evidence.cjs'),u=require('./stage-c-host-utility-diagnostics.cjs'),b=require('./stage-c-linux-bootstrap-r2.cjs'),privacy=require('./stage-c-linux/private-evidence.cjs');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex'),encode=x=>Buffer.from(JSON.stringify(x)+'\n');
// Synthetic keys and an encrypted synthetic private PEM live in memory only.
// No owner key, private path, network, native utility or Docker is accessed.
const key=crypto.generateKeyPairSync('rsa',{modulusLength:3072}),wrong=crypto.generateKeyPairSync('rsa',{modulusLength:3072});
const pem=Buffer.from(key.publicKey.export({type:'spki',format:'pem'})),pins={pemSha256:sha(pem),spkiSha256:sha(key.publicKey.export({type:'spki',format:'der'}))};
const run={repository:'appmeshach/myapp-backend',commit:'a'.repeat(40),runId:'53006813377',runAttempt:'1'},packageSha='b'.repeat(64),sourceSha='1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe';
function fixture(delta={}){
 const report={schema:'BELT_LINUX_BOOTSTRAP_V1',scope:'linux_prerequisite_readiness_only',bootstrapScope:'pinned_dependency_acquisition_only',...run,sourceSha256:sourceSha,packageSha256:packageSha,runtimeGranted:false,pricingCertified:false,status:'HOLD',assertion:'host_utility_owner_mode',settlement:'confirmed',privateMessage:'SENSITIVE_SENTINEL',...delta};
 const sealed=privacy.encryptEnvelope(encode(report),pem,pins.pemSha256);
 return packet(sealed);
}
function packet(sealed){return {'evidence.sealed.json':sealed,'integrity.json':encode({schema:'BELT_STAGING_SEALED_ARTIFACT_V1',scope:'linux_prerequisite_readiness_only',...run,sourceSha256:sourceSha,packageSha256:packageSha,runtimeGranted:false,pricingCertified:false,retentionDays:7,recipientPemSha256:pins.pemSha256,recipientSpkiSha256:pins.spkiSha256,sealedSha256:sha(sealed),sealedBytes:sealed.length})};}
const decrypt=p=>e.decryptReadiness(p,sha(p['integrity.json']),pem,pins,run,packageSha,key.privateKey);
function stats({kind='regular',uid=0,mode=0o100755,nlink=1,ino=1}={}){return {uid,mode,nlink,ino,dev:1,isFile:()=>kind==='regular',isDirectory:()=>kind==='directory',isSymbolicLink:()=>kind==='symlink'};}
function disk(delta={}){
 const files=new Map(u.paths.map((file,i)=>[file,stats({ino:i+10,...delta})]));for(const file of ['/','/usr','/usr/bin','/usr/sbin'])files.set(file,stats({kind:'directory',mode:0o40755,nlink:2,ino:file.length}));
 const calls=[];return {files,calls,lstatSync:file=>{calls.push(['stat',file]);if(!files.has(file))throw Object.assign(Error('SENSITIVE_SENTINEL'),{code:'ENOENT'});return files.get(file);},realpathSync:file=>file,
 openSync:(file,flags)=>{calls.push(['open',file,flags]);return file;},fstatSync:fd=>files.get(fd),readFileSync:fd=>Buffer.from('verified synthetic helper '+fd),closeSync:fd=>calls.push(['close',fd])};
}
test('successful authenticated readiness decryption returns only fixed sanitized fields and keeps runtime HOLD',()=>{
 const out=decrypt(fixture());assert.equal(out.status,'PASS');assert.equal(out.scope,'owner_local_readiness_decryption_only');assert.equal(out.readinessStatus,'HOLD');assert.equal(out.assertion,'host_utility_owner_mode');assert.equal(out.pricingCertified,false);assert.equal(out.runtimeGranted,false);assert.ok(!JSON.stringify(out).includes('SENSITIVE_SENTINEL'));
});
test('readiness PASS requires confirmed original settlement fields and still grants no execution',()=>{
 const values={status:'PASS',assertion:null,settlement:'confirmed',bridgePending:false,remainingNamespaceProcesses:0,stagingExit:0};
 assert.equal(decrypt(fixture(values)).readinessStatus,'PASS');
 for(const delta of [{settlement:'unconfirmed'},{bridgePending:true},{remainingNamespaceProcesses:1},{stagingExit:2},{assertion:'host_utility_owner_mode'}])assert.throws(()=>decrypt(fixture({...values,...delta})));
});
test('encrypted synthetic key unlock rejects wrong passphrase and clears both input buffers',()=>{
 const privateBytes=()=>Buffer.from(key.privateKey.export({type:'pkcs8',format:'pem',cipher:'aes-256-cbc',passphrase:'synthetic-test-passphrase'}));
 const good=privateBytes(),bad=privateBytes();assert.equal(e.unlock(good,'synthetic-test-passphrase').type,'private');assert.ok(good.every(v=>v===0));assert.throws(()=>e.unlock(bad,'wrong'));assert.ok(bad.every(v=>v===0));
});
test('wrong decryption key rejected before plaintext handling',()=>{const p=fixture();assert.throws(()=>e.decryptReadiness(p,sha(p['integrity.json']),pem,pins,run,packageSha,wrong.privateKey),/local_key_identity/);});
test('tampered ciphertext with internally rebound outer hashes still fails AES-GCM authentication',()=>{
 const original=fixture(),env=JSON.parse(original['evidence.sealed.json']),bytes=Buffer.from(env.data,'base64');bytes[0]^=1;env.data=bytes.toString('base64');assert.throws(()=>decrypt(packet(encode(env))));
});
test('bad metadata digest and missing/extra packet files reject',()=>{
 const p=fixture();assert.throws(()=>e.decryptReadiness(p,'0'.repeat(64),pem,pins,run,packageSha,key.privateKey));assert.throws(()=>decrypt({...p,'private.log':Buffer.from('SENSITIVE_SENTINEL')}));const missing={...p};delete missing['evidence.sealed.json'];assert.throws(()=>decrypt(missing));
});
for(const [name,changedRun,changedPackage,changedPins]of [
 ['recipient',run,packageSha,{...pins,pemSha256:'0'.repeat(64)}],['spki',run,packageSha,{...pins,spkiSha256:'0'.repeat(64)}],['commit',{...run,commit:'c'.repeat(40)},packageSha,pins],['run',{...run,runId:'9'},packageSha,pins],['attempt',{...run,runAttempt:'2'},packageSha,pins],['package',run,'c'.repeat(64),pins]
])test('externally bound '+name+' mismatch rejects',()=>{const p=fixture();assert.throws(()=>e.decryptReadiness(p,sha(p['integrity.json']),pem,changedPins,changedRun,changedPackage,key.privateKey));});
for(const delta of [{scope:'acceptance'},{schema:'BELT_NON_SENSITIVE_CANARY_V1'},{pricingCertified:true},{runtimeGranted:true},{commit:'c'.repeat(40)},{packageSha256:'c'.repeat(64)}])test('decrypted scope/context mismatch rejects '+Object.keys(delta)[0],()=>assert.throws(()=>decrypt(fixture(delta))));
test('unknown assertion strings and arbitrary private fields cannot reach sanitized result',()=>{
 const out=decrypt(fixture({assertion:'SENSITIVE_SENTINEL',diagnostic:{message:'SENSITIVE_SENTINEL',phase:'SENSITIVE_SENTINEL'},environment:{secret:'SENSITIVE_SENTINEL'}}));assert.equal(out.assertion,'unclassified_failure');assert.ok(!JSON.stringify(out).includes('SENSITIVE_SENTINEL'));
 assert.throws(()=>decrypt(fixture({diagnostic:{utility:{expectedPath:'/private/SENSITIVE_SENTINEL'}}})));
});
test('all three unchanged utility paths pass exact regular/root/mode/ancestry/open/digest verification',()=>{
 const io=disk(),helpers=u.hostHelpers(io);assert.deepEqual(Object.keys(helpers),u.paths);
 for(const file of u.paths)assert.equal(u.checkHostUtility(file,helpers[file],io),helpers[file]);assert.equal(io.calls.filter(x=>x[0]==='open').length,6);assert.equal(io.calls.filter(x=>x[0]==='close').length,6);
 assert.throws(()=>u.checkHostUtility('/bin/other',undefined,io),/host_utility_path/);
});
for(const [label,delta,condition] of [['owner',{uid:1000},'root_owner'],['group write',{mode:0o100775},'write_restriction'],['other write',{mode:0o100757},'write_restriction'],['directory',{kind:'directory'},'regular_file'],['symlink',{kind:'symlink',mode:0o120777},'no_symlink'],['hardlink',{nlink:2},'regular_file']]){
 test('utility '+label+' identifies exact helper with safe owner/mode/type fields',()=>{
  const io=disk(),file=u.paths[2];io.files.set(file,stats(delta));let error;try{u.checkHostUtility(file,undefined,io);}catch(e){error=e;}
  assert.ok(error);assert.equal(error.utility.expectedPath,file);assert.equal(error.utility.failedCondition,condition);assert.equal(error.utility.uid,delta.uid??0);assert.ok(!io.calls.some(x=>x[0]==='open'));
  const diagnostic=u.attachUtility({category:'operation'},error),out=decrypt(fixture({diagnostic}));assert.deepEqual(out.utility,u.sanitizeUtility(error.utility));assert.ok(!JSON.stringify(out).includes('SENSITIVE_SENTINEL'));
 });
}
test('missing utility and unreadable files use fixed nonsecret categories',()=>{
 const io=disk();io.files.delete(u.paths[0]);assert.throws(()=>u.checkHostUtility(u.paths[0],undefined,io),e=>e.utility.actualFileType==='missing');
 const blocked=disk();blocked.openSync=()=>{throw Object.assign(Error('SENSITIVE_SENTINEL'),{code:'EACCES'});};assert.throws(()=>u.checkHostUtility(u.paths[0],undefined,blocked),e=>e.utility.failedCondition==='readable'&&!JSON.stringify(e.utility).includes('SENSITIVE_SENTINEL'));
});
for(const [name,alter]of [
 ['symlink',io=>io.files.set('/usr/bin',stats({kind:'symlink',mode:0o120777}))],['non-root',io=>io.files.set('/usr',stats({kind:'directory',mode:0o40755,uid:1000}))],['writable',io=>io.files.set('/usr/bin',stats({kind:'directory',mode:0o40777}))],['redirect',io=>{io.realpathSync=p=>p==='/usr/bin'?'/private/SENSITIVE_SENTINEL':p;}]
])test('parent '+name+' anomaly rejects before opening helper',()=>{const io=disk();alter(io);assert.throws(()=>u.checkHostUtility(u.paths[0],undefined,io),e=>e.utility.failedCondition==='ancestor_trust');assert.ok(!io.calls.some(x=>x[0]==='open'));});
test('opened identity races, digest mismatch and changes between checks reject',()=>{
 const io=disk();io.fstatSync=()=>stats({ino:999});assert.throws(()=>u.checkHostUtility(u.paths[0],undefined,io),e=>e.utility.failedCondition==='file_identity');
 const good=disk();assert.throws(()=>u.checkHostUtility(u.paths[0],'0'.repeat(64),good),e=>e.utility.failedCondition==='digest');const h=u.hostHelpers(good);good.files.set(u.paths[0],stats({uid:99}));assert.throws(()=>u.checkHostUtility(u.paths[0],h[u.paths[0]],good));
});
test('real interactive passphrase reader never echoes content and restores terminal mode',async()=>{
 const input=new PassThrough();input.isTTY=true;input.isRaw=false;const modes=[];input.setRawMode=v=>{modes.push(v);input.isRaw=v;};let output='';const p=e.localPassphrase(input,{write:t=>{output+=t;}});input.write('synthetic-no-echo\r');assert.equal(await p,'synthetic-no-echo');assert.deepEqual(modes,[true,false]);assert.ok(!output.includes('synthetic-no-echo'));
});
test('passphrase cancellation and incomplete input restore terminal and reject',async()=>{
 for(const cancel of ['interrupt','end']){const input=new PassThrough();input.isTTY=true;input.isRaw=false;input.setRawMode=v=>{input.isRaw=v;};const p=e.localPassphrase(input,{write:()=>{}});if(cancel==='interrupt')input.write('\u0003');else input.end();await assert.rejects(p);assert.equal(input.isRaw,false);}
});
test('real readiness CLI is local-interactive only; bad/CI invocation prints constant sanitized HOLD exit2',()=>{
 for(const env of [{CI:'true'},{GITHUB_ACTIONS:'true'},{}]){const r=spawnSync(process.execPath,['development/stage-c-github-evidence-r2.cjs','verify-local-readiness','SENSITIVE_SENTINEL'],{env:{...process.env,...env},encoding:'utf8',timeout:5000,windowsHide:true});assert.equal(r.status,2);assert.equal(r.stderr,'');assert.deepEqual(JSON.parse(r.stdout),e.hold());assert.ok(!r.stdout.includes('SENSITIVE_SENTINEL'));}
});
test('original canary functions are delegated unchanged and still decrypt synthetic canary',()=>{
 for(const name of ['decryptCanary','makeCanary','verifyPacket','confirmTransfer'])assert.equal(e[name],legacy[name]);const r={...run,sourceSha256:sourceSha,kind:'canary'},p=e.makeCanary(pem,pins,r);assert.equal(e.decryptCanary(p,sha(p['integrity.json']),pem,pins,r,key.privateKey).scope,'owner_local_canary_decryption_only');assert.throws(()=>decrypt(p));
});
test('actual versioned bootstrap wires utility checks, failure serialization and per-use rechecks only',()=>{
 assert.equal(b.hostDiagnostics.hostHelpers,u.hostHelpers);const source=fs.readFileSync('development/stage-c-linux-bootstrap-r2.cjs','utf8');assert.ok(source.includes('helpers=hostHelpers()'));assert.ok(source.includes('hostDiagnostics.checkHostUtility(file,helpers[file])'));assert.ok(source.includes('hostDiagnostics.attachUtility(report.diagnostic,e)'));
 assert.deepEqual(Object.keys(b.hostHelpers(disk())),u.paths);const io=disk();io.files.set(u.paths[1],stats({uid:1234}));assert.throws(()=>b.hostHelpers(io),error=>error.utility.expectedPath===u.paths[1]&&error.utility.uid===1234);
 assert.deepEqual(u.paths,['/usr/bin/setpriv','/usr/bin/mount','/usr/sbin/ip']);for(const bad of ['entry.main','dispatchB2','acquireClaim','psql','systemctl'])assert.ok(!source.includes(bad));
});
test('versioned delta verifies all changed sources against an external digest and preserves original packages',()=>{
 const bytes=fs.readFileSync('development/stage-c-linux-hold-diagnostic-package.json'),p=b.verify(sha(bytes));assert.equal(p.files.length,4);assert.equal(p.runtimeAuthorized,false);assert.throws(()=>b.verify('0'.repeat(64)));
 assert.equal(sha(fs.readFileSync('development/stage-c-linux-bootstrap-package.json')),'1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201');
});
