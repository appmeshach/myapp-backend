'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib');
const {spawnSync}=require('node:child_process'),yaml=require('yaml'),b=require('./stage-c-linux-bootstrap.cjs');
const pins=require('./stage-c-linux-prerequisites.json'),profile=require('./stage-c-linux/runner-profile.json');
const root=path.resolve(__dirname,'..'),env={GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',RUNNER_TEMP:path.resolve(os.tmpdir()),GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_REPOSITORY:'appmeshach/myapp-backend',GITHUB_REF:'refs/heads/development/stage-c-linux',GITHUB_SHA:'a'.repeat(40)};
function elf(tag){const x=Buffer.alloc(64);Buffer.from('7f454c460201','hex').copy(x);x.writeUInt16LE(62,18);x.write(tag,24);return x;}
function tar(items){const chunks=[];for(const row of items){const h=Buffer.alloc(512),body=row.body??Buffer.alloc(0);h.write(row.name,0,100);h.write('0000500\0',100);h.write('0000000\0',108);h.write('0000000\0',116);h.write(body.length.toString(8).padStart(11,'0')+'\0',124);h.fill(32,148,156);h[156]=(row.type??'0').charCodeAt(0);if(row.link)h.write(row.link,157,100);h.write('ustar\0',257);const sum=[...h].reduce((a,v)=>a+v,0);h.write(sum.toString(8).padStart(6,'0')+'\0 ',148);chunks.push(h,body,Buffer.alloc((512-body.length%512)%512));}return zlib.gzipSync(Buffer.concat([...chunks,Buffer.alloc(1024)]));}
function zip(body,name='deno'){const n=Buffer.from(name),compressed=zlib.deflateRawSync(body),h=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(8,8);h.writeUInt32LE(compressed.length,18);h.writeUInt32LE(body.length,22);h.writeUInt16LE(n.length,26);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(8,10);central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(body.length,24);central.writeUInt16LE(n.length,28);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+n.length,12);end.writeUInt32LE(h.length+n.length+compressed.length,16);return Buffer.concat([h,n,compressed,central,n,end]);}
function fixture(){
 const p=b.paths(env),record=structuredClone(pins),files=new Map(),writes=[],calls=[],requests=[],urls=new Map();
 const nodeFile=elf('node'),nodeArchive=tar([{name:record.tools.node.member,body:nodeFile},{name:'node-v24.13.1-linux-x64/lib/node_modules/npm/bin/npm-cli.js',body:Buffer.from('synthetic npm launcher; never executed')}]);
 record.tools.node.archiveSha256=b.sha(nodeArchive);files.set(path.join(p.work,'node.tar.gz'),nodeArchive);
 for(const x of b.tar(nodeArchive))files.set(path.join(p.work,'node',x.name),x.body);
 const deno=elf('deno'),denoArchive=zip(deno);record.tools.deno.sha256=b.sha(deno);record.tools.deno.bytes=deno.length;record.tools.deno.archiveSha256=b.sha(denoArchive);
 const dockerMembers=record.tools.docker.members.map((m,i)=>{const body=elf('docker'+i);m.sha256=b.sha(body);m.bytes=body.length;return {name:m.member,body};}),dockerArchive=tar(dockerMembers);record.tools.docker.archiveSha256=b.sha(dockerArchive);
 for(const [name,archive] of [['deno',denoArchive],['docker',dockerArchive]]){const pin=record.tools[name];urls.set(pin.origin+pin.archive,archive);urls.set(pin.checksumUrl,Buffer.from(pin.archiveSha256+'  '+pin.archive+'\n'));}
 const cache={schema:'BELT_PUBLIC_LOCKED_CACHE_V1',files:[]};for(let i=0;i<115;i++){const url='https://jsr.io/@std/path/1.1.6/synthetic_'+i+'.ts',body=Buffer.from('export const synthetic = '+i+';'),canonical=Buffer.concat([body,Buffer.from('\n// denoCacheMetadata='),Buffer.from(JSON.stringify({url}))]);urls.set(url,body);cache.files.push({name:b.sha(Buffer.from(url)),url,sha256:b.sha(canonical)});}
 cache.files.sort((a,c)=>a.name<c.name?-1:1);cache.treeSha256=b.sha(Buffer.from(JSON.stringify(cache.files.map(x=>[x.name,x.sha256]))));record.dependencies.portablePublicDenoCache.treeSha256=cache.treeSha256;
 const lock=Buffer.from('synthetic locked npm graph');record.dependencies.npm.lockSha256=b.sha(lock);files.set(path.join(root,'package-lock.json'),lock);
 files.set(path.join(__dirname,'stage-c-linux-prerequisites.json'),b.json(record));files.set(path.join(__dirname,'stage-c-linux-public-cache.json'),b.json(cache));
 const io={plain:f=>{assert.ok(files.has(f),'unbound filesystem fixture');return files.get(f);},absent:f=>assert.ok(!files.has(f),'existing entry'),mkdir:f=>{assert.ok(!files.has(f));files.set(f,null);},exclusive:(f,bytes,mode)=>{assert.ok(!files.has(f));writes.push({file:f,mode});files.set(f,bytes);}};
 const request=async(url,options)=>{requests.push(url.href);assert.equal(options.redirect,'manual');assert.equal(options.signal.aborted,false);assert.ok(urls.has(url.href),'unapproved acquisition URL');return {status:200,headers:new Map(),body:(async function*(){yield urls.get(url.href);})()};};
 const run=async(file,args,options)=>{calls.push({file,args,options});return {exitCode:0,signal:null,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};};
 return {p,record,files,writes,calls,requests,urls,io,request,run};
}
test('actual acquisition succeeds through HTTPS/filesystem/native boundaries; no scripts or services',async()=>{
 const f=fixture(),result=await b.acquire({env,request:f.request,io:f.io,run:f.run});assert.equal(result.status,'PASS');assert.equal(result.cacheFiles,115);assert.equal(result.pricingCertified,false);assert.equal(result.npmScriptsExecuted,false);
 assert.equal(f.requests.length,119);assert.equal(f.writes.length,124);assert.equal(f.calls.length,1);const c=f.calls[0];assert.equal(c.file,f.p.node);assert.ok(c.args.includes('--ignore-scripts'));assert.ok(c.args.includes('--userconfig=/dev/null'));assert.ok(c.args.includes('--globalconfig=/dev/null'));assert.equal(c.options.env.GITHUB_TOKEN,undefined);assert.equal(c.options.env.NODE_OPTIONS,undefined);
 assert.ok(f.writes.every(x=>x.file.startsWith(f.p.work)||x.file.startsWith(f.p.deno)||x.file.startsWith(f.p.cache)));
});
for(const name of ['deno','docker'])test(name+' changed archive fails before executable/native execution',async()=>{
 const f=fixture(),url=f.record.tools[name].origin+f.record.tools[name].archive;f.urls.set(url,Buffer.from('not the reviewed archive'));
 await assert.rejects(b.acquire({env,request:f.request,io:f.io,run:f.run}),/archive_digest/);assert.equal(f.calls.length,0);
});
test('wrong publisher checksum, truncated response and corrupt cache stop before npm',async()=>{
 for(const kind of ['checksum','cache','download']){const f=fixture();if(kind==='checksum')f.urls.set(f.record.tools.deno.checksumUrl,Buffer.from('0'.repeat(64)+'  '+f.record.tools.deno.archive+'\n'));else if(kind==='cache')f.urls.set([...f.urls.keys()].find(x=>x.startsWith('https://jsr.io/')),Buffer.from('changed'));
  const request=kind==='download'?async()=>({status:503,headers:new Map(),body:[] }):f.request;
  await assert.rejects(b.acquire({env,request,io:f.io,run:f.run}));assert.equal(f.calls.length,0);
 }
});
test('npm nonzero/uncertain result never becomes acquisition PASS',async()=>{const f=fixture();await assert.rejects(b.acquire({env,request:f.request,io:f.io,run:async()=>({exitCode:2,signal:null})}),/npm_install/);});
test('Node bundle tampering is rejected before any network request',async()=>{const f=fixture();f.files.set(path.join(f.p.work,'node',f.record.tools.node.member),Buffer.from('changed'));await assert.rejects(b.acquire({env,request:f.request,io:f.io,run:f.run}),/node_bundle_member/);assert.equal(f.requests.length,0);});
test('cache/npm/destination existing entries are refused rather than overwritten',async()=>{
 const f=fixture();f.files.set(f.p.cache,Buffer.from('existing'));await assert.rejects(b.acquire({env,request:f.request,io:f.io,run:f.run}),/existing entry/);assert.equal(f.calls.length,0);
});
test('TAR rejects traversal, duplicate entries, hardlinks and escaping symlinks',()=>{
 for(const items of [[{name:'../outside'}],[{name:'docker/a'},{name:'docker/a'}],[{name:'docker/a',type:'1'}],[{name:'docker/a',type:'2',link:'../../outside'}]])assert.throws(()=>b.tar(tar(items)));
 const archive=tar([{name:'node-root/bin/npm',type:'2',link:'../lib/npm.js'}]);assert.equal(b.tar(archive)[0].link,'../lib/npm.js');
});
test('ZIP accepts exact Deno body, rejects names, inventory, encryption and truncation',()=>{
 const file=elf('test');assert.deepEqual(b.zipDeno(zip(file)),file);assert.throws(()=>b.zipDeno(zip(file,'../deno')));
 const encrypted=zip(file);encrypted.writeUInt16LE(1,encrypted.length-22-46-4+8);assert.throws(()=>b.zipDeno(encrypted));assert.throws(()=>b.zipDeno(zip(file).subarray(0,30)));
});
test('ELF pin includes exact size, hash, architecture and format',()=>{const file=elf('test'),pin={sha256:b.sha(file),bytes:file.length};b.elf(file,pin);assert.throws(()=>b.elf(file,{...pin,bytes:65}));assert.throws(()=>b.elf(file,{...pin,sha256:'0'.repeat(64)}));const wrong=Buffer.from(file);wrong.writeUInt16LE(183,18);assert.throws(()=>b.elf(wrong,{bytes:wrong.length,sha256:b.sha(wrong)}));});
test('network origin, redirect, status, size and cancellation checks fail closed without retry',async()=>{
 let calls=0;const req=async()=>{calls++;return {status:200,headers:new Map(),body:[Buffer.from('too big')]};};
 for(const url of ['http://nodejs.org/a','https://unapproved.invalid/a','https://name:secret@nodejs.org/a'])await assert.rejects(b.download(url,{request:req}));assert.equal(calls,0);
 await assert.rejects(b.download('https://jsr.io/a',{request:req,limit:1}),/download_size/);assert.equal(calls,1);
 await assert.rejects(b.download('https://github.com/denoland/a',{request:async()=>({status:302,headers:new Map([['location','https://unapproved.invalid/asset']])})}),/redirect_destination/);
 const cancelled=new AbortController();cancelled.abort();await assert.rejects(b.download('https://jsr.io/a',{signal:cancelled.signal,request:async(u,o)=>{assert.equal(o.signal.aborted,true);throw Error('cancelled');}}));
});
test('clean process environment excludes all inherited credentials/proxy/config injections',()=>{const p=b.paths(env),e=b.cleanEnv(p,{...env,GITHUB_TOKEN:'untrusted-test-value',ACTIONS_RUNTIME_TOKEN:'untrusted-test-value',NODE_OPTIONS:'untrusted-test-value',HTTPS_PROXY:'untrusted-test-value',NPM_TOKEN:'untrusted-test-value'});for(const n of ['GITHUB_TOKEN','ACTIONS_RUNTIME_TOKEN','NODE_OPTIONS','HTTPS_PROXY','NPM_TOKEN'])assert.equal(e[n],undefined);});
test('six pulls are exact digest/platform commands; no container or volume creation commands',()=>{
 const plan=b.commandPlan(b.paths(env),pins);assert.equal(plan.images.length,6);for(const x of plan.images){assert.deepEqual(x.args.slice(0,6),['--host','unix:///var/run/docker.sock','pull','--platform','linux/amd64',profile.images[x.name].registryManifest]);assert.equal(x.file,'/usr/bin/docker');}
 assert.ok(plan.npm.args.includes('--ignore-scripts'));assert.ok(!JSON.stringify(plan).includes('docker run'));
});
test('bridge is run-scoped, uses an unoccupied subnet, and cleanup requires exact identity',()=>{
 const n=b.bridgeName(env);assert.match(n,/^belt[a-f0-9]{10}$/);assert.notEqual(n,b.bridgeName({...env,GITHUB_RUN_ID:'124'}));
 assert.equal(b.subnet([{dst:'192.168.251.0/24'}]),'192.168.252.1/24');assert.throws(()=>b.subnet([{dst:'192.168.0.0/16'},{dst:'172.16.0.0/12'}]));
 const c=b.daemonConfig(n,'192.168.251.1/24');assert.equal(c.iptables,false);assert.equal(c.ip6tables,false);assert.equal(c['ip-forward'],false);assert.equal(c['ip-masq'],false);assert.equal(c.hosts,undefined);assert.equal(c['data-root'],undefined);assert.equal(c.features['containerd-snapshotter'],true);
 assert.equal(b.sameBridge([{ifindex:4,address:'aa'}],{ifindex:4,address:'aa'}),true);assert.equal(b.sameBridge([{ifindex:5,address:'aa'}],{ifindex:4,address:'aa'}),false);assert.equal(b.sameBridge([{ifindex:4,address:'bb'}],{ifindex:4,address:'aa'}),false);
});
test('private namespace settlement rejects live descendants and ignores reaped/zombie entries',()=>{
 const io={readdirSync:()=>['self','1','2','3','4'],readFileSync:f=>{if(f==='/proc/2/stat')return '2 (worker with spaces) S 0';if(f==='/proc/3/stat')return '3 (exited) Z 0';throw Object.assign(Error('gone'),{code:'ENOENT'});}};
 assert.deepEqual(b.namespaceProcesses(io,1),[2]);
 io.readFileSync=()=> '2 (exited) Z 0';assert.deepEqual(b.namespaceProcesses(io,1),[]);
});
test('rerun/path identities fail closed and actual Windows CLI cannot enter privileged session',()=>{
 assert.throws(()=>b.paths({...env,GITHUB_RUN_ATTEMPT:'2'}),/no_rerun/);assert.throws(()=>b.paths({...env,GITHUB_RUN_ID:'../1'}));
 if(process.platform!=='linux'){const r=spawnSync(process.execPath,['development/stage-c-linux-bootstrap.cjs','session','0'.repeat(64)],{encoding:'utf8',timeout:5000,windowsHide:true});assert.equal(r.status,2);assert.equal(r.stderr,'');assert.ok(r.stdout.includes('check=linux_amd64'));}
});
test('launcher verifies Node archive/checksum/ELF before its first execution; no host daemon replacement',()=>{
 const s=fs.readFileSync('development/stage-c-linux-bootstrap.sh','utf8');assert.ok(s.indexOf(pins.tools.node.archiveSha256)<s.indexOf('/usr/bin/tar --extract'));assert.ok(s.indexOf(pins.tools.node.sha256)<s.indexOf('"$node" development/stage-c-linux-bootstrap.cjs session'));
 assert.ok(s.includes('--mount --pid --fork --mount-proc --kill-child=KILL'));assert.ok(s.includes('/usr/bin/env -i'));assert.ok(s.includes('--disable --proto'));assert.ok(!/systemctl|service docker|docker stop|docker rm|docker run|prune/.test(s));
 const c=fs.readFileSync('development/stage-c-linux-bootstrap.cjs','utf8');for(const forbidden of ['entry.main','acquireClaim','dispatchB2','guardedRemoval','systemctl','--privileged'])assert.ok(!c.includes(forbidden));
 assert.ok(c.includes('private_pid_init'));assert.ok(c.includes('private_namespace'));assert.ok(c.includes("['--make-rprivate','/']"));assert.ok(c.includes('settlement_unconfirmed'));assert.ok(c.includes('independent?new AbortController().signal'));assert.ok(c.includes('if(unresolvedNative||bridgePending)settled=false'));assert.ok(c.includes('bridge_absence_readback'));assert.ok(c.includes('process.exit(code)'));
});
test('workflow uploads only the sealed bootstrap packet and exact integrity file; final HOLD cannot be masked',()=>{
 const w=yaml.parse(fs.readFileSync('development/stage-c-linux-bootstrap.workflow.yml.review','utf8'));assert.deepEqual(Object.keys(w.on),['workflow_dispatch']);assert.deepEqual(w.permissions,{contents:'read',actions:'read'});const j=w.jobs.staging;
 assert.equal(j.services,undefined);assert.equal(j['timeout-minutes'],50);
 const upload=j.steps.find(x=>x.id==='sealed');assert.equal(upload.with['retention-days'],7);assert.equal(upload.with.overwrite,false);assert.equal(upload.with.path.trim().split('\n').length,2);assert.ok(upload.with.path.includes('/evidence/belt-stage-c-staging-'));assert.ok(!upload.with.path.includes('*'));
 const verify=j.steps.find(x=>x.name?.startsWith('Verify externally')).run;assert.ok(verify.includes('APPROVED_BOOTSTRAP_SHA256'));assert.ok(verify.indexOf('sha256sum')<verify.indexOf('jq'));
 assert.equal(j.steps.find(x=>x.id==='downloaded').with['digest-mismatch'],'error');assert.ok(j.steps.at(-1).run.includes('BOOTSTRAP_EXIT_CODE'));assert.ok(j.steps.at(-1).run.includes('exit 2'));
 for(const bad of ['entry.main','stage-c-linux-runtime.cjs','secrets.','docker run','psql'])assert.ok(!JSON.stringify(w).includes(bad));
});
test('all published staging/runtime/source pins remain unchanged',()=>{
 assert.equal(b.sha(fs.readFileSync('development/stage-c-linux-runtime-package.json')),'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886');
 assert.equal(b.sha(fs.readFileSync('development/stage-c-linux-staging.cjs')),'ca8bbd8e4f568c550c14c9b58eedfed189de50e31b042420a73452e5a713ad3a');
 assert.equal(b.sha(fs.readFileSync('development/stage-c-linux/source-allowlist.json')),'1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe');
});
test('real existing sealer and new observer readback bind both packages without pricing authority',()=>{
 const pem=Buffer.from(process.env.RECIPIENT_PUBLIC_PEM??'');assert.ok(pem.length,'BLOCKED: approved public PEM fixture required');const stage=require('./stage-c-linux-staging.cjs');stage.recipient(pem);
 const ctx={repository:'appmeshach/myapp-backend',commit:'a'.repeat(40),runId:'123',runAttempt:'1'},scope={scope:stage.scope,runtimeGranted:false,pricingCertified:false,status:'PASS'};
 const original=stage.packet(scope,pem,ctx,'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886'),pin=stage.sha(original['integrity.json']);
 const bound=b.observerReadback(original,pin,pem,ctx);assert.equal(bound.metadataSha256,pin);assert.deepEqual(Buffer.from(bound.files['evidence.sealed.json'],'base64'),original['evidence.sealed.json']);
 const outer=stage.packet({...scope,bootstrapScope:'pinned_dependency_acquisition_only',observerPacket:bound},pem,ctx,'c'.repeat(64));
 const metadata=stage.verifyPacket(outer,stage.sha(outer['integrity.json']),pem,ctx,'c'.repeat(64));assert.equal(metadata.pricingCertified,false);assert.equal(metadata.runtimeGranted,false);
 assert.throws(()=>b.observerReadback(original,'0'.repeat(64),pem,ctx));assert.throws(()=>b.observerReadback({...original,'evidence.sealed.json':Buffer.from('{}')},pin,pem,ctx));
 assert.throws(()=>stage.packet({...scope,pricingCertified:true},pem,ctx,'c'.repeat(64)));
});
test('bootstrap package requires external digest, exact four-file scope and unchanged approved base',()=>{
 const bytes=fs.readFileSync('development/stage-c-linux-bootstrap-package.json'),digest=b.sha(bytes),p=b.verify(digest);
 assert.equal(p.files.length,4);assert.equal(p.pricingAcceptanceAllowed,false);assert.equal(p.approvedRuntimePackageSha256,'bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886');
 assert.throws(()=>b.verify('0'.repeat(64)),/bootstrap_digest/);assert.throws(()=>b.verify(undefined),/external_bootstrap_digest/);
});
