'use strict';
// Small outer boundary: keep the approved adapter and its acceptance machinery intact.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {sha,root,verifyAllowlist}=require('./stage-c-linux/profile.cjs');
const privacy=require('./stage-c-linux/private-evidence.cjs');
const dependencies=require('./stage-c-linux/dependencies.cjs');
const entry=require('./stage-c-linux/entry.cjs');
const prerequisite=require('./stage-c-linux-prerequisites.cjs');
const artifact=require('./stage-c-github-evidence.cjs');
const pins=require('./stage-c-linux-prerequisites.json');
const ownerPins={pemSha256:'96f2634454391cfe0ebcaf7f8410620fb1a502c5f04410ef4cefed3ec5990d59',spkiSha256:'721b59be781d34cbdacbd2ce578df3c736dc38a5f74f5f7e021cb6b6669d5d26'};
function validateReadiness(bytes,expected,auth){
  assert.match(expected,/^[a-f0-9]{64}$/);assert.equal(sha(bytes),expected,'independent_readiness_digest');
  const r=JSON.parse(bytes);assert.deepEqual(bytes,Buffer.from(JSON.stringify(r,null,2)+'\n'),'readiness_canonical');
  assert.deepEqual(Object.keys(r),['schema','sourceSha256','npmTreeSha256','denoCacheSha256','dockerDaemonSha256','dockerImageStore','imageInspectIds','canaryRunId','ownerDecryption','runtimeGranted']);
  assert.equal(r.schema,'BELT_LINUX_RUNTIME_READINESS_V1');assert.equal(r.sourceSha256,prerequisite.approvedAdapter);
  assert.equal(r.canaryRunId,52877351528);assert.equal(r.ownerDecryption,'PASS');assert.equal(r.runtimeGranted,false);
  assert.match(r.npmTreeSha256,/^[a-f0-9]{64}$/);assert.equal(r.npmTreeSha256,auth.npmTreeSha256);
  assert.equal(r.denoCacheSha256,pins.dependencies.portablePublicDenoCache.treeSha256);assert.equal(r.denoCacheSha256,auth.denoCacheSha256);
  assert.equal(r.dockerDaemonSha256,pins.tools.docker.members.find(x=>x.member==='docker/dockerd').sha256);
  assert.equal(r.dockerImageStore,'verified_containerd_snapshotter');
  const profile=require('./stage-c-linux/runner-profile.json');assert.deepEqual(r.imageInspectIds,Object.fromEntries(Object.entries(profile.images).map(([name,image])=>[name,image.configImageId])));
  for(const name of ['node','deno'])assert.equal(auth.tools[name].sha256,pins.tools[name].sha256,'reviewed_tool_binding');
  assert.equal(auth.tools.docker.sha256,pins.tools.docker.members.find(x=>x.member==='docker/docker').sha256);
  assert.equal(auth.recipientSha256,ownerPins.pemSha256);return r;
}
function githubContext(env){return artifact.context({repository:env.GITHUB_REPOSITORY,commit:env.GITHUB_SHA,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT,sourceSha256:prerequisite.approvedAdapter,kind:'acceptance'});}
function renderAuthorization(bindings,readinessBytes,approvedReadinessSha256){
  // Pure preparation only; no private publication and no implicit owner grant.
  assert.equal(sha(readinessBytes),approvedReadinessSha256,'independent_readiness_digest');
  const r=JSON.parse(readinessBytes);
  assert.deepEqual(Object.keys(bindings),['suffix','runnerTemp','tools','denoCache','recipientPath']);
  const auth={schema:'BELT_LINUX_STAGE_C_SINGLE_USE_V1',scope:'fresh_synthetic_stage_c_server_and_web_only',sourceAllowlistSha256:prerequisite.approvedAdapter,
    suffix:bindings.suffix,runnerTemp:bindings.runnerTemp,tools:bindings.tools,npmTreeSha256:r.npmTreeSha256,
    denoCache:bindings.denoCache,denoCacheSha256:r.denoCacheSha256,recipientPath:bindings.recipientPath,recipientSha256:ownerPins.pemSha256,removeOnPass:true};
  validateReadiness(readinessBytes,approvedReadinessSha256,auth);
  const bytes=Buffer.from(JSON.stringify(auth,null,2)+'\n');entry.validateRecord(bytes,sha(bytes),prerequisite.approvedAdapter,bindings.runnerTemp);return bytes;
}
function packetFromClosedEntry({auth,exitCode,bytes,expectedSha256,pem,run}){
  assert.ok([0,2].includes(exitCode),'native_result_unconfirmed');assert.match(auth.suffix,/^[a-f0-9]{24}$/);
  assert.equal(run.kind,'acceptance');assert.equal(auth.recipientSha256,ownerPins.pemSha256);
  // This is evidence eligibility only. It cannot certify pricing or infer PASS from an envelope.
  const packet=artifact.packet(bytes,expectedSha256,pem,ownerPins,run);
  return {packet,acceptanceExitCode:exitCode,metadataSha256:sha(packet['integrity.json']),acceptanceCertified:false};
}
function verifySupplement(expected){
  assert.match(expected,/^[a-f0-9]{64}$/);const file=path.join(__dirname,'stage-c-linux-runtime-package.json');const bytes=fs.readFileSync(file);assert.equal(sha(bytes),expected,'external_runtime_package_digest');const pkg=JSON.parse(bytes);
  assert.equal(pkg.approvedAdapterSha256,prerequisite.approvedAdapter);
  for(const row of pkg.files){const b=require('./stage-c-linux/profile.cjs').readPlain(root,row.path);assert.equal(sha(b),row.sha256,'runtime_supplement_integrity');}return pkg;
}
function absent(file){try{fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return;throw error;}throw new Error('destination_has_existing_entry');}
function confirmArtifact({downloaded,expectedMetadataSha256,pem,run,outcome,artifactId,archiveDigest,acceptanceExitCode}){
  assert.ok([0,2].includes(acceptanceExitCode),'native_result_unconfirmed');assert.equal(run.kind,'acceptance');
  const result=artifact.confirmTransfer(outcome,artifactId,archiveDigest,downloaded,expectedMetadataSha256,pem,ownerPins,run);
  return {...result,acceptanceExitCode,exitCode:acceptanceExitCode};
}
async function main(args){
  assert.equal(process.platform,'linux','linux_only');assert.equal(process.arch,'x64');
  if(args[0]==='confirm'){
    assert.equal(args.length,2);verifySupplement(args[1]);const run=githubContext(process.env);assert.match(process.env.ACCEPTANCE_EXIT_CODE,/^(0|2)$/);
    const downloaded=artifact.assertExactDirectory(path.join(process.env.RUNNER_TEMP,`belt-stage-c-download-${run.runId}-${run.runAttempt}`));
    const result=confirmArtifact({downloaded,expectedMetadataSha256:process.env.EXPECTED_METADATA_SHA256,pem:Buffer.from(process.env.RECIPIENT_PUBLIC_PEM??''),run,
      outcome:process.env.UPLOAD_OUTCOME,artifactId:process.env.ARTIFACT_ID,archiveDigest:process.env.ARTIFACT_DIGEST,acceptanceExitCode:Number(process.env.ACCEPTANCE_EXIT_CODE)});
    console.log(JSON.stringify(result));return result.exitCode;
  }
  assert.equal(args.length,5);
  const [authorizationPath,authorizationSha,readinessPath,readinessSha,packageSha]=args;
  verifySupplement(packageSha);const list=JSON.parse(fs.readFileSync(path.join(__dirname,'stage-c-linux/source-allowlist.json')));verifyAllowlist(root,list,prerequisite.approvedAdapter);
  privacy.assertPrivate(authorizationPath);privacy.assertPrivate(path.dirname(authorizationPath));privacy.assertPrivate(readinessPath);
  const auth=entry.validateRecord(fs.readFileSync(authorizationPath),authorizationSha,prerequisite.approvedAdapter,process.env.RUNNER_TEMP);
  validateReadiness(fs.readFileSync(readinessPath),readinessSha,auth);const run=githubContext(process.env);
  privacy.assertPrivate(auth.recipientPath);const pem=fs.readFileSync(auth.recipientPath);prerequisite.publicRecipient(pem,ownerPins.pemSha256,ownerPins.spkiSha256);
  // Before the adapter can acquire its one-use fence, reject stale artifact/run paths.
  const packetPath=path.join(auth.runnerTemp,`belt-stage-c-artifact-${run.runId}-${run.runAttempt}`);
  absent(packetPath);absent(path.join(auth.runnerTemp,'belt-stage-c-linux-'+auth.suffix));
  dependencies.verifyPackageTree(root,auth.npmTreeSha256);assert.equal(dependencies.treeDigest(auth.denoCache),auth.denoCacheSha256);
  await prerequisite.verifyVendor(root,auth.denoCache,pins.dependencies.lockedVendor);
  let exitCode=2,thrown=false;
  try {exitCode=await entry.main(authorizationPath,authorizationSha,prerequisite.approvedAdapter);}catch{thrown=true;}
  // Exactly one invocation. Never retry main(), recreate a fence, or seal a plaintext fallback.
  const session=path.join(auth.runnerTemp,'belt-stage-c-linux-'+auth.suffix);
  privacy.assertPrivate(session);absent(path.join(session,'work'));
  const sealed=path.join(session,'evidence.sealed.json');privacy.assertPrivate(sealed);
  const bytes=fs.readFileSync(sealed);const prepared=packetFromClosedEntry({auth,exitCode:thrown?2:exitCode,bytes,expectedSha256:sha(bytes),pem,run});
  artifact.writePacket(auth.runnerTemp,run,prepared.packet);
  // The enclosing reviewed workflow must run upload/download on ready=true even if native exit is2.
  fs.appendFileSync(process.env.GITHUB_OUTPUT,`ready=true\nmetadata_sha256=${prepared.metadataSha256}\nacceptance_exit_code=${prepared.acceptanceExitCode}\n`);
  console.log(JSON.stringify({status:prepared.acceptanceExitCode===0?'PASS':'HOLD',scope:'local_acceptance_finished_artifact_retention_pending',acceptanceExitCode:prepared.acceptanceExitCode,artifactReadback:'pending',nativeVisibleDisclosureAcceptance:'pending'}));
  return prepared.acceptanceExitCode;
}
if(require.main===module)main(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(()=>{console.log('BELT_LINUX_RUNTIME=HOLD stage=runtime_gate preserve_evidence=yes no_retry=yes');process.exitCode=2;});
module.exports={validateReadiness,renderAuthorization,githubContext,packetFromClosedEntry,verifySupplement,confirmArtifact,absent,main};
