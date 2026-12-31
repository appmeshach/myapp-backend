'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const { verifyAllowlist, root, sha, admission,assertRuntimeReady } = require('./profile.cjs');
const { assertPrivate, noRedirect, createSession, sealSession, removePlaintext,validateRecipient,capturePrivateOutput } = require('./private-evidence.cjs');
const { treeDigest, verifyPackageTree, verifyStagedGraph, verifyConstructionGraph,verifyAdapterGraph,verifyEdgeGraph } = require('./dependencies.cjs');
const { stageSuite, sourceAccess, suite } = require('./construction.cjs');
let entryPhase='host_platform';

function validateRecord(bytes, expected, sourceDigest, runnerTemp, uid = process.getuid?.()) {
  assert.match(expected, /^[a-f0-9]{64}$/); assert.equal(sha(bytes), expected, 'authorization_digest');
  const auth = JSON.parse(bytes);
  assert.deepEqual(bytes, Buffer.from(JSON.stringify(auth,null,2)+'\n'), 'authorization_canonical');
  assert.deepEqual(Object.keys(auth), ['schema','scope','sourceAllowlistSha256','suffix','runnerTemp','tools','npmTreeSha256','denoCache','denoCacheSha256','recipientPath','recipientSha256','removeOnPass']);
  assert.equal(auth.schema,'BELT_LINUX_STAGE_C_SINGLE_USE_V1');
  assert.equal(auth.scope,'fresh_synthetic_stage_c_server_and_web_only');
  assert.equal(auth.sourceAllowlistSha256,sourceDigest); assert.match(auth.suffix,/^[a-f0-9]{24}$/);
  assert.equal(auth.runnerTemp,runnerTemp); assert.equal(auth.removeOnPass,true);
  assert.deepEqual(Object.keys(auth.tools),['node','deno','docker']);
  for(const [name,tool]of Object.entries(auth.tools)) {
    assert.ok(path.posix.isAbsolute(tool.path));assert.match(tool.sha256,/^[a-f0-9]{64}$/);
    assert.equal(tool.version,{node:'24.13.1',deno:'2.1.4',docker:'29.10.2'}[name]);
    assert.deepEqual(Object.keys(tool),name==='docker'?['path','sha256','version','serverVersion']:['path','sha256','version']);
    if(name==='docker')assert.equal(tool.serverVersion,'29.10.2');
  }
  for(const key of ['npmTreeSha256','denoCacheSha256','recipientSha256'])assert.match(auth[key],/^[a-f0-9]{64}$/);
  return auth;
}
async function verifyExecutables(auth, native, nodePath=process.execPath) {
  assert.equal(auth.tools.node.path,nodePath,'node_executable_selection');
  for(const [kind,tool]of Object.entries(auth.tools)) {
    noRedirect(tool.path);const st=fs.statSync(tool.path);assert.ok(st.isFile()&&(st.mode&0o022)===0,'unsafe_executable');
    assert.equal(sha(fs.readFileSync(tool.path)),tool.sha256,'executable_digest');
    const result=await native(tool.path,['--version'],{timeoutMs:5000,maxBytes:4096,env:{PATH:'/usr/bin:/bin'}});
    assert.equal(result.exitCode,0);assert.equal(result.signal,null);
    const text=result.stdout.toString();
    const pattern=kind==='node'?/^v24\.13\.1\r?\n$/:kind==='deno'?/^deno 2\.1\.4(?:\s|$)/:/^Docker version 29\.10\.2,/;
    assert.ok(pattern.test(text),'executable_version');
  }
}
function safeReport(record) {
  const out={};
  for(const key of ['status','stage','case','category','operation','settlement','caseCount','nativeExitCode']) {
    const v=record[key];
    if(typeof v==='string'&&/^[A-Za-z0-9_-]{1,90}$/.test(v))out[key]=v;
    else if(Number.isSafeInteger(v)&&v>=0&&v<10000)out[key]=v;
  }
  if(typeof record.assertionId==='string'&&/^[a-zA-Z0-9_-]+\.(?:mjs|cjs|ts):\d{1,5}$/.test(record.assertionId))out.assertionId=record.assertionId;
  for(const key of ['required','observed'])if(Number.isFinite(record[key])&&Math.abs(record[key])<1e12)out[key]=record[key];
  return { ...out,executionPlatform:'linux',scope:'stage_c_local_server_and_web',nativeVisibleDisclosureAcceptance:'pending' };
}
async function prepareVendor(staged, auth, read) {
  const vendor=await import(pathToFileURL(path.join(staged.suiteDirectory,'local-vendor.mjs')));
  const lock=JSON.parse(read(suite+'deno.lock'));
  const exported=await vendor.exportLockedCache(auth.denoCache,staged.directory,lock);
  const imports={};
  for(const [specifier,value]of Object.entries(exported.imports))imports[specifier]=path.posix.relative(suite+'overlay',value.slice('file:///stage-c/'.length));
  assert.ok(Object.keys(imports).length>0);
  fs.writeFileSync(path.join(staged.suiteDirectory,'overlay','deno.json'),JSON.stringify({imports,lock:false,nodeModulesDir:'none'},null,2)+'\n',{flag:'wx',mode:0o444});
  // Public source/vendor bytes only: readable through the exact readonly bind.
  // The enclosing run/work directories and secret env/evidence stay0700/0600.
  function readable(dir){for(const name of fs.readdirSync(dir)){const file=path.join(dir,name),st=fs.lstatSync(file);assert.ok(!st.isSymbolicLink());
    if(st.isDirectory())readable(file);else fs.chmodSync(file,0o444);}fs.chmodSync(dir,0o555);}
  readable(staged.directory);return exported.files;
}
async function main(authorizationPath,authorizationSha256,sourceDigest) {
  entryPhase='host_platform';
  assert.equal(process.platform,'linux','linux_host_required');assert.equal(process.arch,'x64');
  entryPhase='source_integrity';
  const listBytes=fs.readFileSync(path.join(__dirname,'source-allowlist.json'));
  assert.equal(sha(listBytes),sourceDigest,'external_source_digest');
  const list=JSON.parse(listBytes);verifyAllowlist(root,list,sourceDigest);
  entryPhase='authorization_and_private_path';assertPrivate(authorizationPath);assertPrivate(path.dirname(authorizationPath));
  const auth=validateRecord(fs.readFileSync(authorizationPath),authorizationSha256,sourceDigest,process.env.RUNNER_TEMP);
  const read=sourceAccess(root,list);
  assert.equal(sha(fs.readFileSync(path.join(root,'package-lock.json'))),JSON.parse(read('development/stage-c-linux/runner-profile.json')).dependencies.npmLock.sha256);
  const {runNative}=await import(pathToFileURL(path.join(root,suite,'native-command.mjs')));
  entryPhase='linux_executable_bindings';await verifyExecutables(auth,runNative);
  assertRuntimeReady(JSON.parse(read('development/stage-c-linux/runner-profile.json')),auth.tools);
  entryPhase='dependency_bindings';verifyPackageTree(root,auth.npmTreeSha256);
  assert.equal(treeDigest(auth.denoCache),auth.denoCacheSha256,'cache_binding');
  entryPhase='private_evidence_recipient';const recipient=fs.readFileSync(noRedirect(auth.recipientPath));validateRecipient(recipient,auth.recipientSha256);
  const ts=createRequire(path.join(root,'package.json'))('typescript');verifyConstructionGraph(root,list,ts);verifyAdapterGraph(root,list,ts);
  // Fresh real admission precedes even the exclusive execution/evidence fence.
  entryPhase='resource_admission';const info=await runNative(auth.tools.docker.path,['--host','unix:///var/run/docker.sock','info','--format','{{json .}}'],{timeoutMs:8000,maxBytes:65536});
  assert.equal(info.exitCode,0);const observed=JSON.parse(info.stdout);assert.equal(observed.OSType,'linux');assert.equal(observed.ServerVersion,auth.tools.docker.serverVersion);
  const disk=fs.statfsSync(observed.DockerRootDir);
  admission({availableMiB:Math.floor(require('node:os').freemem()/1048576),freeDockerMiB:Math.floor(disk.bavail*disk.bsize/1048576)},'staging');
  entryPhase='execution_fence';const session=createSession(auth.runnerTemp,auth.suffix);let result=2,privateClosed=false,closing=false,terminalReport;
  const capture=capturePrivateOutput(session.work);
  const closePrivate=()=>{if(closing)return;closing=true;capture.restore();const sealed=sealSession(session,recipient,auth.recipientSha256);
    assert.match(sealed.sha256,/^[a-f0-9]{64}$/);removePlaintext(session);privateClosed=true;};
  const onExit=()=>{try{closePrivate();}catch{process.exitCode=2;}};
  const onTerminate=()=>process.emit('SIGINT');process.once('exit',onExit);process.on('SIGTERM',onTerminate);
  try {
    entryPhase='production_construction';
    const staged=await stageSuite({root,list,destination:path.join(session.work,'source')});
    const vendorFiles=await prepareVendor(staged,auth,read);const graph=verifyStagedGraph(staged.directory,root,ts),edgeGraph=verifyEdgeGraph(staged.directory,ts);
    fs.writeFileSync(path.join(session.work,'dependency-readback.json'),JSON.stringify({executionPlatform:'linux',sourceDigest,graph,edgeGraph,vendorFiles},null,2)+'\n',{flag:'wx',mode:0o600});
    const runtime=await import(pathToFileURL(path.join(__dirname,'runtime.mjs')));
    const driver=await import(pathToFileURL(path.join(staged.suiteDirectory,'entry.mjs')));
    const runAuth={...auth,evidenceRoot:session.work,sourceManifestSha256:'8f1475ab231232cf72ca72c6a38407daf3b7fc224d164d46c922a39bc7925851'};
    entryPhase='acceptance_execution';result=await driver.executeAcceptance({auth:runAuth,authorizationPath,authorizationSha256,approvedManifest:sourceDigest,
      runtimeFactory:options=>runtime.createLinuxRuntime({...options,root,list,staged}),report:value=>{
        if(value.status==='PASS'&&value.stage==='STAGE_C_LOCAL_SERVER_AND_WEB_RENDER_COMPLETE')terminalReport=value;
        else capture.report(JSON.stringify(safeReport(value))+'\n');}});
  } finally {
    // Seal on both PASS and HOLD. Never expose/upload private bytes. Only after
    // certain local encrypted readback may this run's plaintext be removed.
    entryPhase='private_evidence_closeout';try{closePrivate();}finally{process.off('exit',onExit);process.off('SIGTERM',onTerminate);}
  }
  assert.equal(privateClosed,true);if(result===0){assert.ok(terminalReport);console.log(JSON.stringify({...safeReport(terminalReport),privatePlaintextCleanupVerified:true}));}return result;
}
if(require.main===module){
  (async()=>{try{assert.equal(process.argv.length,5);process.exitCode=await main(...process.argv.slice(2));}
    catch(error){console.log(JSON.stringify({status:'HOLD',check:entryPhase,category:error.category==='resource_admission'?'resource_admission':error.name==='AssertionError'?'assertion':'operation',
      required:Number.isFinite(error.required)?error.required:null,observed:Number.isFinite(error.observed)?error.observed:null,noRetry:true,nativeExitCode:Number.isInteger(error.exitCode)?error.exitCode:null}));process.exitCode=2;}})();
}
module.exports={validateRecord,verifyExecutables,safeReport,prepareVendor,main};
