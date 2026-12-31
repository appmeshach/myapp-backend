'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {pathToFileURL}=require('node:url');
const p=require('./profile.cjs'),construction=require('./construction.cjs'),deps=require('./dependencies.cjs'),entry=require('./entry.cjs'),privacy=require('./private-evidence.cjs');
const list=JSON.parse(fs.readFileSync(path.join(__dirname,'source-allowlist.json'))),profile=require('./runner-profile.json');
const canonical=x=>Buffer.from(JSON.stringify(x,null,2)+'\n');
function temp(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'belt-linux-adapter-'));t.after(()=>{function writable(dir){if(!fs.existsSync(dir))return;fs.chmodSync(dir,0o700);for(const n of fs.readdirSync(dir)){const f=path.join(dir,n),s=fs.lstatSync(f);if(s.isDirectory()&&!s.isSymbolicLink())writable(f);else if(s.isFile())fs.chmodSync(f,0o600);}}writable(root);fs.rmSync(root,{recursive:true,force:true});});return root;}
const tool=kind=>({path:'/approved/'+kind,sha256:'1'.repeat(64),version:profile.tools[kind].version,...(kind==='docker'?{serverVersion:'29.10.2'}:{})});
function record(){return {schema:'BELT_LINUX_STAGE_C_SINGLE_USE_V1',scope:profile.scope,sourceAllowlistSha256:'a'.repeat(64),suffix:'b'.repeat(24),runnerTemp:'/private/runner',tools:{node:tool('node'),deno:tool('deno'),docker:tool('docker')},npmTreeSha256:'c'.repeat(64),denoCache:'/private/cache',denoCacheSha256:'d'.repeat(64),recipientPath:'/private/recipient.pem',recipientSha256:'e'.repeat(64),removeOnPass:true};}
test('canonical fresh Linux owner record binds all tools, source and private recipient',()=>{
 const a=record();assert.deepEqual(entry.validateRecord(canonical(a),p.sha(canonical(a)),a.sourceAllowlistSha256,a.runnerTemp),a);
 for(const change of [x=>x.scope='windows_recovery',x=>x.tools.docker.sha256=null,x=>x.tools.deno.version='2.2.0',x=>x.tools.docker.serverVersion='latest',x=>x.removeOnPass=false,x=>x.extra='unexpected']){const b=structuredClone(a);change(b);assert.throws(()=>entry.validateRecord(canonical(b),p.sha(canonical(b)),a.sourceAllowlistSha256,a.runnerTemp));}
 assert.throws(()=>entry.validateRecord(canonical(a),'0'.repeat(64),a.sourceAllowlistSha256,a.runnerTemp));
 assert.throws(()=>entry.validateRecord(canonical(a),p.sha(canonical(a)),'f'.repeat(64),a.runnerTemp));
});
test('all reused production CJS components construct without native execution or private evidence',()=>{
 const c=construction.constructModules(p.root,list);
 for(const [object,method]of [[c.bootstrap,'databaseArguments'],[c.initializer,'initializePlatform'],[c.helper,'runHelper'],[c.socket,'toSocketOnly'],[c.bindings,'replay'],[c.catalog,'postGate'],[c.provision,'operations']])assert.equal(typeof object[method],'function');
 assert.equal(c.inputs.migrations.length,109);assert.equal(c.bindings.endpoint,'unix:///var/run/docker.sock');
 const config=c.catalog.parseDeclaredConfiguration('SET search_path="" SET statement_timeout=\'10s\' SET lock_timeout=\'8s\'');
 assert.deepEqual(config,['lock_timeout=8s','search_path=""','statement_timeout=10s']);
});
test('real static construction graph is allowlisted; removing one required module fails closed',()=>{
 const ts=require('typescript'),graph=deps.verifyConstructionGraph(p.root,list,ts);assert.ok(graph.length>=10);
 assert.ok(deps.verifyAdapterGraph(p.root,list,ts).includes('development/stage-c-linux/runtime.mjs'));
 const altered=structuredClone(list);altered.files=altered.files.filter(row=>row.path!==construction.r19+'helper-capability.cjs');
 assert.throws(()=>deps.verifyConstructionGraph(p.root,altered,ts),/not_allowlisted/);
});
test('staged real driver/runtime/receipt and frontend import closure resolves without Windows authorization',async t=>{
 const root=temp(t),staged=await construction.stageSuite({root:p.root,list,destination:path.join(root,'source')});
 const graph=deps.verifyStagedGraph(staged.directory,p.root,require('typescript'));
 assert.ok(graph.files.some(f=>f.endsWith('receipt-store.cjs')));
 assert.ok(graph.files.some(f=>f.endsWith('lifecycle-suite.mjs')));
 assert.ok(graph.files.some(f=>f.endsWith('rendered-disclosure.mjs')));
 const driver=await import(pathToFileURL(path.join(staged.suiteDirectory,'entry.mjs')));
 assert.equal(driver.requiredCases.length,18);assert.equal(typeof driver.executeAcceptance,'function');
 const ctor=await import('./runtime.mjs');let calls=0;
 const runtime=await ctor.createLinuxRuntime({root:p.root,list,staged,auth:{...record(),evidenceRoot:root},persist:()=>{throw new Error('unexpected_write');},wholeDeadlineAt:performance.now()+60000,native:async()=>{calls++;throw new Error('unexpected_native');}});
 assert.equal(calls,0);
 for(const name of ['baseline','bootstrap','storage','auth','socketOnly','replay','install','stageServices','beginSuite','usage','settle','cleanup','verifyInheritedSettlement'])assert.equal(typeof runtime[name],'function',name);
 await assert.rejects(runtime.production.processes.run(['--host','unix:///var/run/docker.sock','start','f'.repeat(64)]),/unowned_mutation/);assert.equal(calls,0);
 const {StageCEvidence}=await import(pathToFileURL(path.join(staged.suiteDirectory,'evidence.mjs')));
 const evidence=new StageCEvidence(path.join(root,'receipts'),'a'.repeat(24));
 if(process.platform==='win32'){
  await assert.rejects(evidence.publish({stage:'offline-probe',status:'PASS',executionPlatform:'linux'}),e=>e.receiptUpdateUncertain===true);
  assert.equal(evidence.uncertain,true);await assert.rejects(evidence.publish({stage:'no-retry'}));
  assert.equal(fs.readdirSync(path.join(root,'receipts','a'.repeat(24))).filter(n=>/^\d{6}\.json$/.test(n)).length,1);
 }else{const b=await evidence.publish({stage:'offline-probe',status:'PASS',executionPlatform:'linux'});assert.equal((await evidence.confirm(b)).executionPlatform,'linux');}
 fs.unlinkSync(path.join(staged.suiteDirectory,'lifecycle-sql.mjs'));assert.throws(()=>deps.verifyStagedGraph(staged.directory,p.root,require('typescript')));
});
test('actual Linux factory baseline accepts only pinned image observations and a fresh daemon',async t=>{
 const root=temp(t),staged=await construction.stageSuite({root:p.root,list,destination:path.join(root,'source')});
 const {createLinuxRuntime}=await import('./runtime.mjs');const calls=[];
 const native=async(exe,args,options)=>{calls.push(args);assert.equal(options.input,'');let value;
  const op=args[2];if(op==='info')value=JSON.stringify({OSType:'linux',ServerVersion:'29.10.2',DockerRootDir:'/'});
  else if(op==='ps'||op==='volume'||op==='network')value='';
  else if(op==='image'){const image=Object.values(profile.images).find(x=>x.registryManifest===args.at(-1));assert.ok(image);value=JSON.stringify([{Id:image.configImageId,RepoDigests:[image.registryManifest],Os:'linux',Architecture:'amd64',Config:{Volumes:{}}}]);}
  else throw new Error('unexpected_boundary');
  return {exitCode:0,signal:null,stdout:Buffer.from(value),stderr:Buffer.alloc(0)};};
 const runtime=await createLinuxRuntime({root:p.root,list,staged,auth:{...record(),evidenceRoot:root},persist:()=>{throw new Error('no_write');},wholeDeadlineAt:performance.now()+60000,native,hostPortProbe:async ports=>assert.deepEqual(ports,[55431,55434,55433]),resources:()=>({availableMiB:16384})});
 await runtime.baseline(AbortSignal.timeout(10000));assert.equal(calls.filter(a=>a[2]==='image').length,6);
 assert.ok(calls.every(a=>!['create','start','exec','rm'].includes(a[2])));
 const bad=await createLinuxRuntime({root:p.root,list,staged,auth:{...record(),evidenceRoot:root},persist:()=>{},wholeDeadlineAt:performance.now()+60000,resources:()=>({availableMiB:643}),native});
 await assert.rejects(bad.baseline(AbortSignal.timeout(10000)),/ram_admission/);
});
test('missing source binding cannot construct the runtime',()=>{
 const changed=structuredClone(list);changed.files=changed.files.filter(row=>row.path!==construction.fresh+'database-bootstrap.cjs');
 assert.throws(()=>construction.constructModules(p.root,changed),/unbound_source/);
});
test('actual reused PostgreSQL command construction puts executable before assignments and bounds SQL',async()=>{
 const {operations,stateSql}=require('./reused-operations.cjs');let call;
 const target={containerId:'c'.repeat(64),databaseName:'belt_b1_'+'b'.repeat(24),systemIdentifier:'1234567890123456789',databaseOid:5};
 const ops=operations({production:{runId:'b'.repeat(24),api:{exec:async(...args)=>{call=args;return Buffer.from('0\n');}}},target,signal:AbortSignal.timeout(1000),identityCheck:stateSql,producer:'belt_b2_fixture_test'});
 await ops.send({sql:'SELECT 0;',role:'supabase_admin'});
 assert.equal(call[1][0],'/usr/bin/env');assert.ok(call[1][1].startsWith('PGAPPNAME='));assert.ok(call[1].includes('--host=/belt-owned/socket'));
 assert.ok(call[3].input.includes('BELT B2 connection identity mismatch'));assert.ok(call[3].input.endsWith('SELECT 0;\n'));assert.equal(call[3].milliseconds,22000);
});
test('pending-marker guard blocks continuation and unchanged role setup uses pg_db_role_setting',()=>{
 const guard=require('./pending-guard.cjs').hasPendingQualificationOperation;
 for(const key of ['bootstrapPending','socketTransitionPending','ledgerInitializationPending','replayPending','matrixPending','activeOperation'])assert.equal(guard({[key]:true}),true);
 const sql=fs.readFileSync(path.join(__dirname,'role-setup.sql'),'utf8');assert.ok(sql.includes('pg_catalog.pg_authid'));assert.ok(sql.includes('pg_catalog.pg_db_role_setting'));assert.ok(!sql.includes('rolconfig'));
});
test('private envelope encrypts real bytes and authenticates with owner-only key',()=>{
 const {publicKey,privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:3072});const pub=publicKey.export({type:'spki',format:'pem'});const payload=Buffer.from('synthetic-private-value-not-for-public-output');
 const bytes=privacy.encryptEnvelope(payload,Buffer.from(pub),p.sha(pub)),e=JSON.parse(bytes);
 assert.ok(!bytes.includes(payload));const key=crypto.privateDecrypt({key:privateKey,oaepHash:'sha256',padding:crypto.constants.RSA_PKCS1_OAEP_PADDING},Buffer.from(e.key,'base64'));
 const decrypt=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'base64'));decrypt.setAAD(Buffer.from(e.schema));decrypt.setAuthTag(Buffer.from(e.tag,'base64'));
 assert.deepEqual(Buffer.concat([decrypt.update(Buffer.from(e.data,'base64')),decrypt.final()]),payload);
 assert.throws(()=>privacy.encryptEnvelope(payload,Buffer.from(pub),'0'.repeat(64)),/recipient_binding/);
 const privateBytes=Buffer.from(privateKey.export({type:'pkcs8',format:'pem'}));assert.throws(()=>privacy.validateRecipient(privateBytes,p.sha(privateBytes)),/private_recipient_forbidden/);
});
test('private ownership/mode failures and out-of-tree hardlinks are rejected',t=>{
 privacy.ownedMode({uid:1001,mode:0o40700},1001,0o700);
 assert.throws(()=>privacy.ownedMode({uid:1002,mode:0o40700},1001,0o700));assert.throws(()=>privacy.ownedMode({uid:1001,mode:0o40755},1001,0o700));
 const root=temp(t);fs.mkdirSync(path.join(root,'work'));fs.writeFileSync(path.join(root,'outside'),'x');fs.linkSync(path.join(root,'outside'),path.join(root,'work','linked'));
 assert.throws(()=>privacy.filesBeneath(path.join(root,'work')),/private_link_outside_tree/);
});
test('public result excludes evidence paths, tokens, credentials and unknown body fields',()=>{
 const result=entry.safeReport({status:'HOLD',stage:'baseline',category:'assertion',evidenceRoot:'/private/secret',token:'secret',body:{password:'secret'},nativeExitCode:2});
 assert.ok(!JSON.stringify(result).includes('secret'));assert.equal(result.status,'HOLD');assert.equal(result.nativeExitCode,2);assert.equal(result.nativeVisibleDisclosureAcceptance,'pending');
});
test('missing dependency tree binding and redirected dependencies fail closed',t=>{
 const root=temp(t);fs.mkdirSync(path.join(root,'node_modules'));fs.writeFileSync(path.join(root,'package-lock.json'),JSON.stringify({packages:{}}));
 assert.throws(()=>deps.verifyPackageTree(root,'0'.repeat(64)),/npm_tree_binding/);
 fs.mkdirSync(path.join(root,'real'));fs.symlinkSync(path.join(root,'real'),path.join(root,'node_modules','redirect'),process.platform==='win32'?'junction':'dir');
 assert.throws(()=>deps.treeDigest(path.join(root,'node_modules')),/dependency_redirected/);
});
test('actual existing native runner propagates nonzero exit and settles a cancelled child',async()=>{
 const {runNative}=await import('../../supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/native-command.mjs');
 const child=await runNative(process.execPath,['-e',"process.stderr.write('offline fixture');process.exit(3)"],{timeoutMs:3000});assert.equal(child.exitCode,3);assert.equal(child.stderr.toString(),'offline fixture');
 await assert.rejects(runNative(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:150}),e=>e.code==='ETIMEDOUT'&&e.settled===true);
});
test('Linux-only private session fence cannot run on Windows',t=>{
 const root=temp(t);if(process.platform!=='linux')assert.throws(()=>privacy.createSession(root,'a'.repeat(24)));else{
  const session=privacy.createSession(root,'a'.repeat(24));privacy.assertPrivate(session.work);
  assert.throws(()=>privacy.createSession(root,'a'.repeat(24)));privacy.removePlaintext(session);assert.equal(fs.existsSync(session.work),false);
 }
});
test('real executable validator checks hashes, selection and versions before any Docker operation',async t=>{
 const root=temp(t),a=record();
 for(const kind of ['node','deno','docker']){const file=path.join(root,kind+'.fixture');fs.writeFileSync(file,'offline-'+kind);fs.chmodSync(file,0o500);a.tools[kind].path=file;a.tools[kind].sha256=p.sha(fs.readFileSync(file));}
 const calls=[];const native=async(file,args)=>{calls.push({file,args});assert.deepEqual(args,['--version']);return{exitCode:0,signal:null,stdout:Buffer.from(file===a.tools.node.path?'v24.13.1\n':file===a.tools.deno.path?'deno 2.1.4 (fixture)\n':'Docker version 29.10.2, fixture\n'),stderr:Buffer.alloc(0)};};
 await entry.verifyExecutables(a,native,a.tools.node.path);assert.equal(calls.length,3);
 a.tools.node.sha256='0'.repeat(64);await assert.rejects(entry.verifyExecutables(a,native,a.tools.node.path),/executable_digest/);assert.equal(calls.length,3);
});
test('raw process output is confined and public reporting remains sanitized',t=>{
 const root=temp(t),capture=privacy.capturePrivateOutput(root);
 try{process.stdout.write('offline-private-stdout');process.stderr.write('offline-private-stderr');}finally{capture.restore();}
 const bytes=fs.readFileSync(path.join(root,'private-runtime.log'),'utf8');assert.equal(bytes,'offline-private-stdoutoffline-private-stderr');
});
test('missing durable cleanup evidence rejects before any removal interface',t=>{
 const root=temp(t),run='a'.repeat(24);fs.mkdirSync(path.join(root,'receipts',run),{recursive:true});
 assert.throws(()=>privacy.assertCleanupEvidence(root,run,{containerId:'c'.repeat(64)},[]),/cleanup_evidence_absent/);
 const target={containerId:'c'.repeat(64),databaseOid:5,systemIdentifier:'1234567890123456789'},directory=path.join(root,'receipts',run);
 const save=(name,record)=>{const bytes=canonical({...record,runId:run,executionPlatform:'linux'});fs.writeFileSync(path.join(directory,name),bytes);return {filename:name,sha256:p.sha(bytes),confirmed:true};};
 const b=save('000001.json',{case:'fixture-case',status:'PASS',targetId:target.containerId,databaseOid:target.databaseOid,systemIdentifier:target.systemIdentifier});
 const lost=save('000002.json',{stage:'lost-ack-attestation',status:'PASS',publishAttempts:1,readbacks:1,lostAcknowledgements:1,incorrectPasswordRejected:true});
 const eligible={stage:'cleanup-eligibility',status:'PASS',target,casePasses:[{name:'fixture-case',filename:b.filename,receiptSha256:b.sha256}],lostAckAttestation:lost};
 save('000003.json',eligible);assert.equal(privacy.assertCleanupEvidence(root,run,target,['fixture-case']).status,'PASS');
 assert.throws(()=>privacy.assertCleanupEvidence(root,run,{...target,databaseOid:6},['fixture-case']));
});
test('actual CLI preflight refuses unsupported platform or absent approval without execution',async()=>{
 const {runNative}=await import('../../supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/native-command.mjs');
 const result=await runNative(process.execPath,[path.join(__dirname,'entry.cjs'),'not-an-authorization','0'.repeat(64),'0'.repeat(64)],{timeoutMs:5000,maxBytes:4096});
 assert.equal(result.exitCode,2);const report=JSON.parse(result.stdout);assert.equal(report.status,'HOLD');assert.equal(report.noRetry,true);
 assert.equal(report.check,process.platform==='linux'?'source_integrity':'host_platform');assert.ok(!result.stdout.includes('not-an-authorization'));
});
test('actual staged inspector rejects declared-only ports and accepts exact effective loopback mapping',async t=>{
 const root=temp(t),staged=await construction.stageSuite({root:p.root,list,destination:path.join(root,'source')});
 const graph=await import(pathToFileURL(path.join(staged.suiteDirectory,'service-graph.mjs'))),executor=await import(pathToFileURL(path.join(staged.suiteDirectory,'service-executor.mjs')));
 const suffix='a'.repeat(24),target={containerId:'c'.repeat(64),volumeName:'belt_b1_data_'+suffix,databaseName:'belt_b1_'+suffix,imageId:profile.images.database.configImageId};
 const plan=graph.servicePlan({suffix,target,sourceDirectory:'/source',environmentFiles:{auth:'/private/auth.env',postgrest:'/private/postgrest.env',edge:'/private/edge.env'}}),authPlan=plan.services[0];
 const row={Id:'d'.repeat(64),Name:'/'+authPlan.name,Image:authPlan.image,Config:{User:'10001:10001',Labels:{'org.belt.stage-c':suffix}},State:{Running:true,OOMKilled:false},ExecIDs:[],
  HostConfig:{ReadonlyRootfs:true,CapDrop:['ALL'],CapAdd:[],SecurityOpt:['no-new-privileges:true'],Privileged:false,Memory:192*1048576,MemorySwap:192*1048576,NanoCpus:500000000,PidsLimit:64,RestartPolicy:{Name:'no'},NetworkMode:plan.network,PortBindings:{'9999/tcp':[{HostIp:'127.0.0.1',HostPort:'55431'}]},Mounts:[{Type:'volume',Source:target.volumeName,Target:'/belt-stage-c-socket',ReadOnly:true,VolumeOptions:{Subpath:'socket'}}]},
  Mounts:[{Type:'volume'}],NetworkSettings:{Networks:{[plan.network]:{NetworkID:'e'.repeat(64)}},Ports:{}}};
 const service=executor.createServiceExecutor({production:{api:{capture:async()=>JSON.stringify([row])}},target,plan,suffix});
 service.owned.networkId='e'.repeat(64);const bound={id:row.Id,plan:authPlan,running:true};
 await assert.rejects(service.inspectService(bound,AbortSignal.timeout(1000)),/effective_loopback_publication/);
 row.NetworkSettings.Ports={'9999/tcp':[{HostIp:'127.0.0.1',HostPort:'55431'}]};assert.equal((await service.inspectService(bound,AbortSignal.timeout(1000))).Id,row.Id);
});
test('bounded settlement survives an expired whole-run clock and refuses lifecycle commands',async t=>{
 const root=temp(t),staged=await construction.stageSuite({root:p.root,list,destination:path.join(root,'source')});const {createLinuxRuntime}=await import('./runtime.mjs');let calls=0;
 const runtime=await createLinuxRuntime({root:p.root,list,staged,auth:{...record(),evidenceRoot:root},persist:()=>{},wholeDeadlineAt:performance.now()-1,
  native:async(file,args,options)=>{calls++;assert.ok(options.timeoutMs<=18000);return {exitCode:0,signal:null,stdout:Buffer.from('{}'),stderr:Buffer.alloc(0)};}});
 const info=['--host','unix:///var/run/docker.sock','info'];await assert.rejects(runtime.production.processes.run(info),/whole_run_deadline/);assert.equal(calls,0);
 await runtime.settle(AbortSignal.timeout(1000));await runtime.production.processes.run(info);assert.equal(calls,1);
 await assert.rejects(runtime.production.processes.run(['--host','unix:///var/run/docker.sock','start','c'.repeat(64)]),/settlement_lifecycle_forbidden/);
 await assert.rejects(runtime.settle(AbortSignal.timeout(1000)),/settlement_already_attempted/);
});
