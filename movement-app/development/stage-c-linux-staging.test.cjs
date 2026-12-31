'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process'),yaml=require('yaml'),ts=require('typescript');
const s=require('./stage-c-linux-staging.cjs'),pins=require('./stage-c-linux-prerequisites.json');
const profile=require('./stage-c-linux/runner-profile.json'),cache=require('./stage-c-linux-public-cache.json');
const paths={node:'/tools/node',deno:'/tools/deno',docker:'/usr/bin/docker',npm:'/source/node_modules',cache:'/cache'};
const run={repository:'appmeshach/myapp-backend',commit:'b'.repeat(40),runId:'123',runAttempt:'1'};
function fixture(){
 const calls=[],digests=new Map([[paths.node,pins.tools.node.sha256],[paths.deno,pins.tools.deno.sha256],[paths.docker,pins.tools.docker.members[0].sha256]]);
 const root=path.resolve(__dirname,'..');digests.set(path.join(root,'package-lock.json'),pins.dependencies.npm.lockSha256);
 digests.set(path.join(root,pins.dependencies.denoLock.path),pins.dependencies.denoLock.sha256);
 for(const row of cache.files)digests.set(path.join(paths.cache,row.name),row.sha256);
 const io={digest:f=>{assert.ok(digests.has(f),'unexpected_filesystem_read');return digests.get(f);},text:()=> 'root = "/var/lib/containerd"\n',
  daemon:()=>({pid:42,sha256:pins.tools.docker.members[1].sha256}),tree:()=> 'a'.repeat(64),memory:()=>4096,disk:()=>20000,port:async()=>true};
 const replies={node:'v24.13.1\n',deno:'deno 2.1.4 (stable, release, x86_64-unknown-linux-gnu)\n',
  version:JSON.stringify({Client:{Version:'29.10.2'},Server:{Version:'29.10.2'}}),
  info:JSON.stringify({OSType:'linux',Architecture:'x86_64',DockerRootDir:'/var/lib/docker',DriverStatus:[['driver-type','io.containerd.snapshotter.v1']]}),
  containers:'',volumes:'',networks:['bridge','host','none'].map((Name,i)=>JSON.stringify({Name,ID:String(i)})).join('\n')};
 for(const [n,i] of Object.entries(profile.images))replies['image_'+n]=JSON.stringify([{Id:i.configImageId,Os:'linux',Architecture:'amd64',RepoDigests:[i.registryManifest]}]);
 const commands=s.commands(paths,profile);
 const native=async command=>{const name=Object.keys(commands).find(n=>JSON.stringify(commands[n])===JSON.stringify(command));assert.ok(name,'unapproved_native_command');calls.push(name);
  return {started:true,code:0,timedOut:false,cancelled:false,settled:true,stdout:replies[name],stderrObserved:false};};
 return {calls,digests,io,replies,native};
}
const observe=f=>s.observe(paths,pins,profile,cache,f.io,f.native);
test('real staging observer succeeds with scripted native/filesystem observations, never pricing certification',async()=>{
 const f=fixture(),r=await observe(f);assert.equal(r.status,'PASS');assert.equal(r.scope,s.scope);assert.equal(r.runtimeGranted,false);assert.equal(r.pricingCertified,false);
 assert.equal(r.checks.length,12);assert.deepEqual(f.calls,['node','deno','version','info','containers','volumes','networks',...Object.keys(profile.images).map(n=>'image_'+n)]);
 assert.equal(r.observations.npm_tree.independentApproval,'pending');
});
test('native capability gate rejects every mutation/acceptance name before the process boundary',async()=>{
 const f=fixture(),execute=s.executor(s.commands(paths,profile),f.native);
 for(const name of ['main','acceptance','claim','provision','sql','migrate','fixtures','deploy','exec','run','start','restart','stop','rm','pull','build','npm','shell','constructor','__proto__'])
  await assert.rejects(execute(name),/native_capability_denied/);
 assert.equal(f.calls.length,0);
 for(const c of Object.values(s.commands(paths,profile)))assert.ok(c.args[0]==='--version'||c.args[0]==='--host');
});
for(const [name,change,id] of [
 ['low RAM',f=>{f.io.memory=()=>2367;},'ram_staging'],
 ['low staging disk',f=>{f.io.disk=()=>10239;},'disk_staging'],
 ['unbound executable',f=>f.digests.set(paths.deno,'0'.repeat(64)),'tool_deno'],
 ['wrong daemon',f=>{f.io.daemon=()=>({sha256:'0'.repeat(64)});},'daemon_hash'],
 ['wrong package lock',f=>{f.io.digest=()=> '0'.repeat(64);},'tool_node'],
 ['missing npm tree',f=>{f.io.tree=()=>null;},'npm_tree_digest'],
 ['wrong cache file',f=>f.digests.set(path.join(paths.cache,cache.files[0].name),'0'.repeat(64)),'public_cache_hash'],
 ['wrong image store',f=>{f.replies.info=JSON.stringify({OSType:'linux',Architecture:'x86_64',DockerRootDir:'/var/lib/docker',DriverStatus:[]});},'containerd_snapshotter'],
 ['nonempty daemon',f=>{f.replies.containers='unexpected';},'empty_daemon'],
 ['wrong image',f=>{f.replies.image_edge=JSON.stringify([{Id:'sha256:'+'0'.repeat(64),Os:'linux',Architecture:'amd64',RepoDigests:[]}]);},'image_edge'],
 ['occupied port',f=>{f.io.port=async()=>false;},'loopback_port'],
 ['unexpected containerd root',f=>{f.io.text=()=> 'root = "/elsewhere"\n';},'containerd_root']
])test(name+' produces readiness HOLD only',async()=>{const f=fixture();change(f);const r=await observe(f);assert.equal(r.status,'HOLD');assert.equal(r.assertion,id);assert.equal(r.pricingCertified,false);});
test('native nonzero, timeout, incomplete settlement and cancellation stop without retry',async()=>{
 for(const delta of [{code:2},{timedOut:true},{settled:false},{cancelled:true}]){
  const f=fixture();let count=0;f.native=async()=>{count++;return {started:true,code:0,timedOut:false,cancelled:false,settled:true,stdout:'secret stderr is never returned',...delta};};
  const r=await observe(f);assert.equal(count,1);assert.equal(r.status,'HOLD');assert.equal(r.assertion,'native_node');assert.ok(!JSON.stringify(r).includes('secret stderr'));
 }
 const controller=new AbortController();controller.abort();const f=fixture();assert.equal((await s.observe(paths,pins,profile,cache,f.io,f.native,controller.signal)).status,'HOLD');assert.equal(f.calls.length,0);
});
test('actual native boundary bounds a harmless hanging child and observes settlement',async()=>{
 const r=await s.nativeProcess({file:process.execPath,args:['-e','setTimeout(()=>{},60000)']},{timeoutMs:100,signal:new AbortController().signal});
 assert.equal(r.timedOut,true);assert.equal(r.settled,true);assert.notEqual(r.code,0);
});
test('filesystem tree observation matches production excludeBin algorithm; redirects rejected',t=>{
 const parent=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'belt-staging-test-'));const identity=fs.realpathSync(parent);
 t.after(()=>{assert.equal(fs.realpathSync(parent),identity);fs.rmSync(parent,{recursive:true,maxRetries:0});});
 fs.mkdirSync(path.join(parent,'pkg'));fs.writeFileSync(path.join(parent,'pkg/a'),'only synthetic dependency');
 fs.mkdirSync(path.join(parent,'.bin'));fs.writeFileSync(path.join(parent,'.bin/ignored'),'never executed');
 assert.equal(s.tree(parent,{excludeBin:true}),s.sha(Buffer.from(JSON.stringify([['pkg/a',s.sha(Buffer.from('only synthetic dependency'))]]))));
 const link=path.join(parent,'redirect');fs.symlinkSync(path.join(parent,'missing'),link,process.platform==='win32'?'junction':'dir');assert.throws(()=>s.tree(parent,{excludeBin:true}));assert.throws(()=>s.regular(path.join(link,'file')));
});
test('static production import/call graph has no entry, runtime, dispatcher, SQL or claim construction',()=>{
 const seen=new Set();
 function walk(file){if(seen.has(file))return;seen.add(file);const text=fs.readFileSync(file,'utf8');
  const ast=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  function visit(n){if(ts.isCallExpression(n)&&n.expression.getText(ast)==='require'){
   assert.equal(n.arguments.length,1);let dep;
   if(ts.isStringLiteral(n.arguments[0]))dep=n.arguments[0].text;
   else{
    // Existing evidence helper has one hash-bound computed safe-leaf import.
    assert.equal(path.basename(file),'stage-c-github-evidence.cjs');assert.equal(n.arguments[0].getText(ast),'prerequisitePath');
    assert.ok(text.includes("path.join(__dirname,'stage-c-linux-prerequisites.cjs')"));
    const pin=path.join(__dirname,'stage-c-linux-prerequisites.cjs');
    assert.equal(s.sha(fs.readFileSync(pin)),'bf07cc1d2a27f65191bee18d00becede6fa607027f6464d0eddf97dee600cd51');dep='./stage-c-linux-prerequisites.cjs';
   }
   if(!dep.startsWith('node:')){assert.ok(dep.startsWith('.'));const target=path.resolve(path.dirname(file),dep);
    assert.ok(!/(?:entry|runtime|construction|bindings|dispatcher|operations|acceptance|claim|sql)(?:\.|\/)/i.test(path.basename(target)),target);
    if(!target.endsWith('.json'))walk(target);
   }
  }
  // No ESM dynamic-import escape or computed require.
  assert.ok(!(ts.isCallExpression(n)&&n.expression.kind===ts.SyntaxKind.ImportKeyword&&file.endsWith('stage-c-linux-staging.cjs')));
  ts.forEachChild(n,visit);
  }visit(ast);
 }
 walk(path.join(__dirname,'stage-c-linux-staging.cjs'));
 const text=fs.readFileSync(path.join(__dirname,'stage-c-linux-staging.cjs'),'utf8');
 for(const forbidden of ['entry.main','createSession(','acquireClaim(','dispatchB2(','execSync(','spawnSync(','import('])assert.ok(!text.includes(forbidden),forbidden);
 assert.ok(![...seen].some(f=>f.endsWith('stage-c-linux-runtime.cjs')));
});
test('actual public recipient is mandatory; real approved encryption and exact packet/readback cannot overstate scope',()=>{
 const pem=Buffer.from(process.env.RECIPIENT_PUBLIC_PEM??'');assert.ok(pem.length,'BLOCKED: approved public PEM unavailable; no synthetic key substitution');s.recipient(pem);
 const report={schema:'BELT_LINUX_STAGING_READINESS_V1',scope:s.scope,runtimeGranted:false,pricingCertified:false,status:'PASS',checks:[]};
 const packet=s.packet(report,pem,run,'a'.repeat(64)),digest=s.sha(packet['integrity.json']);
 const m=s.verifyPacket(packet,digest,pem,run,'a'.repeat(64));assert.equal(m.pricingCertified,false);assert.equal(m.retentionDays,7);
 for(const mutate of [p=>{p['extra.txt']=Buffer.from('x');},p=>{p['evidence.sealed.json']=Buffer.from('{}');},p=>{const m=JSON.parse(p['integrity.json']);m.pricingCertified=true;p['integrity.json']=s.encode(m);}]){
  const copy={...packet};mutate(copy);assert.throws(()=>s.verifyPacket(copy,s.sha(copy['integrity.json']),pem,run,'a'.repeat(64)));
 }
 assert.throws(()=>s.packet({...report,runtimeGranted:true},pem,run,'a'.repeat(64)));
 assert.throws(()=>s.verifyPacket(packet,digest,pem,{...run,commit:'c'.repeat(40)},'a'.repeat(64)));
 assert.throws(()=>s.verifyPacket(packet,digest,pem,run,'d'.repeat(64)));
});
test('separate manual workflow calls only the staging CLI and encrypted exact-ID readback',()=>{
 const w=yaml.parse(fs.readFileSync('development/stage-c-linux-staging.workflow.yml.review','utf8'));
 assert.deepEqual(Object.keys(w.on),['workflow_dispatch']);assert.deepEqual(Object.keys(w.on.workflow_dispatch.inputs),['approved_package_sha256']);
 assert.deepEqual(w.permissions,{contents:'read',actions:'read'});assert.equal(Object.keys(w.jobs).length,1);
 const j=w.jobs.staging;assert.equal(j.services,undefined);const text=JSON.stringify(j);
 for(const forbidden of ['stage-c-linux-runtime.cjs','entry.main','acceptance-driver','authorization','docker run','docker start','npm run','psql'])assert.ok(!text.includes(forbidden));
 const upload=j.steps.find(x=>x.id==='sealed');assert.equal(upload.with['retention-days'],7);assert.equal(upload.with.overwrite,false);assert.equal(upload.with.path.trim().split('\n').length,2);assert.ok(!upload.with.path.includes('*'));
 assert.equal(j.steps.find(x=>x.id==='downloaded').with['digest-mismatch'],'error');assert.ok(j.steps.at(-1).run.includes('exit 2'));
 const runs=j.steps.filter(x=>x.run);assert.equal(runs.length,4);assert.ok(runs[1].run.includes('staging.cjs stage'));assert.ok(runs[2].run.includes('staging.cjs confirm'));
});
test('actual CLI refuses Windows or acceptance mode without any application execution',()=>{
 const r=spawnSync(process.execPath,['development/stage-c-linux-staging.cjs','acceptance','0'.repeat(64)],{encoding:'utf8',timeout:5000,windowsHide:true});
 assert.equal(r.status,2);assert.equal(r.stderr,'');assert.ok(r.stdout.includes('BELT_LINUX_STAGING=HOLD'));assert.ok(!r.stdout.includes('STAGE_C_ACCEPTANCE_COMPLETE'));
});
test('actual workflow bootstrap rejects an unapproved package before loading any staging code',()=>{
 const w=yaml.parse(fs.readFileSync('development/stage-c-linux-staging.workflow.yml.review','utf8'));
 const text=w.jobs.staging.steps.find(x=>x.name==='Verify package externally before loading staging source').run.trim();
 assert.ok(text.startsWith("node -e '")&&text.endsWith("'"));
 const js=text.slice(9,-1),r=spawnSync(process.execPath,['-e',js],{encoding:'utf8',timeout:5000,windowsHide:true,env:{...process.env,APPROVED_PACKAGE_SHA256:'0'.repeat(64)}});
 assert.equal(r.status,2);assert.equal(r.stderr,'');assert.ok(r.stdout.includes('check=package_binding'));assert.ok(!js.includes('require("./'));
});
test('acceptance path remains byte-for-byte unchanged',()=>{
 assert.equal(s.sha(fs.readFileSync('development/stage-c-linux-runtime.cjs')),'437618f98e0fc955e937eeae7ffb691af678b09e7741ac79f006e761e24e52e8');
 assert.equal(s.sha(fs.readFileSync('development/stage-c-linux-runtime.steps.yml.review')),'dacd12e33fc7e7149f8d2731f1d830c2caf254e314c73c281b330bad16ec76b0');
});
