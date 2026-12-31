'use strict';
// Versioned owner-local extension. Original canary implementation stays byte-identical.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),encode=x=>Buffer.from(JSON.stringify(x)+'\n');
const legacyPath=path.join(__dirname,'stage-c-github-evidence.cjs');
assert.equal(sha(fs.readFileSync(legacyPath)),'3e112c0a2dc64ab032c98763ba61bec8f7788b8d809a6ad012c14f584044042a','original_verifier_binding');
const legacy=require(legacyPath),utility=require('./stage-c-host-utility-diagnostics.cjs'),privacy=require('./stage-c-linux/private-evidence.cjs');
const sourceSha='1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe',scope='linux_prerequisite_readiness_only';
const owner={pemSha256:'96f2634454391cfe0ebcaf7f8410620fb1a502c5f04410ef4cefed3ec5990d59',spkiSha256:'721b59be781d34cbdacbd2ce578df3c736dc38a5f74f5f7e021cb6b6669d5d26'};
function context(run){
 assert.deepEqual(Object.keys(run),['repository','commit','runId','runAttempt']);assert.equal(run.repository,'appmeshach/myapp-backend');assert.match(run.commit,/^[a-f0-9]{40}$/);
 assert.match(run.runId,/^[1-9][0-9]{0,19}$/);assert.equal(run.runAttempt,'1');return run;
}
function verifyReadinessPacket(files,metadataSha,pem,pins,run,packageSha){
 context(run);assert.match(packageSha,/^[a-f0-9]{64}$/);assert.match(metadataSha,/^[a-f0-9]{64}$/);
 assert.deepEqual(Object.keys(files).sort(),['evidence.sealed.json','integrity.json']);assert.equal(sha(files['integrity.json']),metadataSha,'metadata_readback');
 const e=legacy.envelope(files['evidence.sealed.json'],pem,pins);
 const expected={schema:'BELT_STAGING_SEALED_ARTIFACT_V1',scope,...run,sourceSha256:sourceSha,packageSha256:packageSha,runtimeGranted:false,pricingCertified:false,
  retentionDays:7,recipientPemSha256:pins.pemSha256,recipientSpkiSha256:pins.spkiSha256,sealedSha256:sha(files['evidence.sealed.json']),sealedBytes:files['evidence.sealed.json'].length};
 assert.deepEqual(files['integrity.json'],encode(expected),'readiness_metadata_binding');return e;
}
function withClear(e,pins,keyObject,inspect){
 assert.equal(sha(crypto.createPublicKey(keyObject).export({type:'spki',format:'der'})),pins.spkiSha256,'local_key_identity');
 let key,first,last,clear;
 try{
  key=crypto.privateDecrypt({key:keyObject,oaepHash:'sha256',padding:crypto.constants.RSA_PKCS1_OAEP_PADDING},Buffer.from(e.key,'base64'));
  const d=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'base64'));d.setAAD(Buffer.from(e.schema));d.setAuthTag(Buffer.from(e.tag,'base64'));
  first=d.update(Buffer.from(e.data,'base64'));last=d.final();clear=Buffer.concat([first,last]);return inspect(clear);
 }finally{key?.fill(0);first?.fill(0);last?.fill(0);clear?.fill(0);}
}
const assertions=new Set(['host_utility_owner_mode','host_utility_no_symlink','host_utility_regular_file','host_utility_root_owner','host_utility_write_restriction','host_utility_ancestor_trust','host_utility_file_identity','host_utility_digest','host_utility_readable','host_utility_changed','settlement_unconfirmed','encrypted_publication','observer_evidence_unconfirmed','native_result','complete']);
function sanitizedReport(clear,run,packageSha){
 const r=JSON.parse(clear);assert.deepEqual(clear,encode(r),'readiness_plaintext_canonical');
 assert.equal(r.schema,'BELT_LINUX_BOOTSTRAP_V1');assert.equal(r.scope,scope);assert.equal(r.bootstrapScope,'pinned_dependency_acquisition_only');
 for(const [name,value]of Object.entries({...context(run),sourceSha256:sourceSha,packageSha256:packageSha,runtimeGranted:false,pricingCertified:false}))assert.equal(r[name],value,'readiness_plaintext_binding');
 assert.ok(['PASS','HOLD'].includes(r.status));assert.ok(['confirmed','unconfirmed'].includes(r.settlement));
 if(r.status==='PASS')assert.ok(r.assertion===null&&r.settlement==='confirmed'&&r.bridgePending===false&&r.remainingNamespaceProcesses===0&&r.stagingExit===0,'readiness_pass_consistency');
 const assertion=r.assertion===null?null:assertions.has(r.assertion)?r.assertion:'unclassified_failure';
 const out={status:'PASS',scope:'owner_local_readiness_decryption_only',readinessStatus:r.status,assertion,settlement:r.settlement,runtimeGranted:false,pricingCertified:false};
 if(r.diagnostic?.utility)out.utility=utility.sanitizeUtility(r.diagnostic.utility);
 // Deliberately ignore private fields, arbitrary messages, phase names, paths,
 // nested evidence, environment, response bodies and all unclassified strings.
 return out;
}
function decryptReadiness(files,metadataSha,pem,pins,run,packageSha,keyObject){
 const e=verifyReadinessPacket(files,metadataSha,pem,pins,run,packageSha);return withClear(e,pins,keyObject,clear=>sanitizedReport(clear,run,packageSha));
}
function unlock(bytes,passphrase){
 try{assert.ok(bytes.length<32768&&bytes.toString().startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----'),'encrypted_key_required');return crypto.createPrivateKey({key:bytes,passphrase});}
 finally{bytes.fill(0);}
}
async function localPassphrase(input=process.stdin,output=process.stderr){
 assert.ok(!process.env.CI&&!process.env.GITHUB_ACTIONS&&input.isTTY,'owner_local_interactive_only');
 return new Promise((resolve,reject)=>{let text='';const raw=!!input.isRaw;
  const finish=()=>{input.off('data',read);input.off('end',ended);input.off('error',ended);input.setRawMode(raw);input.pause();output.write('\n');};
  const ended=()=>{finish();text='';reject(Error('local_input_incomplete'));};
  const read=chunk=>{for(const ch of chunk.toString()){if(ch==='\r'||ch==='\n'){finish();resolve(text);text='';return;}if(ch==='\u0003'){ended();return;}if(ch==='\u007f'||ch==='\b')text=text.slice(0,-1);else if(ch>=' '){if(text.length>=1024){ended();return;}text+=ch;}}};
  output.write('Local encrypted-key passphrase: ');input.setRawMode(true);input.on('data',read);input.once('end',ended);input.once('error',ended);input.resume();
 });
}
function hold(){return {status:'HOLD',scope:'owner_local_readiness_decryption_only',category:'readiness_evidence_gate',runtimeGranted:false,pricingCertified:false};}
async function cli(mode,args,env=process.env){
 if(mode!=='verify-local-readiness')return legacy.cli(mode,args,env);
 assert.ok(!process.env.GITHUB_ACTIONS&&!process.env.CI&&!env.GITHUB_ACTIONS&&!env.CI&&process.stdin.isTTY,'owner_local_interactive_only');assert.equal(args.length,11);
 const [directory,pemPath,pemSha,spkiSha,metadataSha,keyPath,commit,runId,runAttempt,packageSha,approvedDeltaSha]=args;
 require('./stage-c-linux-bootstrap-r2.cjs').verify(approvedDeltaSha);
 assert.equal(pemSha,owner.pemSha256);assert.equal(spkiSha,owner.spkiSha256);
 const run=context({repository:'appmeshach/myapp-backend',commit,runId,runAttempt}),downloaded=legacy.assertExactDirectory(directory);
 privacy.noRedirect(pemPath);const pem=fs.readFileSync(pemPath);
 const stageFile=path.join(__dirname,'stage-c-linux-staging.cjs');assert.equal(sha(fs.readFileSync(stageFile)),'ca8bbd8e4f568c550c14c9b58eedfed189de50e31b042420a73452e5a713ad3a','original_readiness_verifier_binding');
 const stage=require(stageFile);stage.verifyPackage('bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886');
 stage.verifyPacket(downloaded,metadataSha,pem,run,packageSha);verifyReadinessPacket(downloaded,metadataSha,pem,owner,run,packageSha);
 privacy.noRedirect(keyPath);const st=fs.lstatSync(keyPath);assert.ok(st.isFile()&&st.nlink===1&&st.size<32768,'local_key_file');
 // No argv/environment passphrase, plaintext output or decrypted file writes.
 let passphrase=await localPassphrase(),bytes,key;
 let fd;
 try{fd=fs.openSync(keyPath,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));const opened=fs.fstatSync(fd);assert.ok(opened.dev===st.dev&&opened.ino===st.ino&&opened.isFile()&&opened.nlink===1,'local_key_identity');bytes=fs.readFileSync(fd);key=unlock(bytes,passphrase);}finally{bytes?.fill(0);passphrase='';if(fd!==undefined)fs.closeSync(fd);}
 console.log(JSON.stringify(decryptReadiness(downloaded,metadataSha,pem,owner,run,packageSha,key)));return 0;
}
if(require.main===module)cli(process.argv[2],process.argv.slice(3)).then(code=>{process.exitCode=code;}).catch(()=>{console.log(JSON.stringify(hold()));process.exitCode=2;});
module.exports={...legacy,verifyReadinessPacket,decryptReadiness,sanitizedReport,unlock,localPassphrase,hold,cli};
