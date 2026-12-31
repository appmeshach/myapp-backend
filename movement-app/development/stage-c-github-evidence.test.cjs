'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');const yaml=require('yaml');
const p=require('./stage-c-github-evidence.cjs'),{sha,approvedAdapter}=require('./stage-c-linux-prerequisites.cjs');
// Ephemeral synthetic TEST key objects only, in memory; no owner key/credential
// is generated, no private PEM is exported or written, and no network is used.
const fixture=crypto.generateKeyPairSync('rsa',{modulusLength:3072});
const wrongFixture=crypto.generateKeyPairSync('rsa',{modulusLength:3072});
const pem=Buffer.from(fixture.publicKey.export({type:'spki',format:'pem'}));
const pins={pemSha256:sha(pem),spkiSha256:sha(fixture.publicKey.export({type:'spki',format:'der'}))};
const run={repository:'appmeshach/myapp-backend',commit:'a'.repeat(40),runId:'12345',runAttempt:'1',sourceSha256:approvedAdapter,kind:'canary'};
const packet=p.makeCanary(pem,pins,run),expected=sha(packet['integrity.json']);
const clone=()=>Object.fromEntries(Object.entries(packet).map(([k,v])=>[k,Buffer.from(v)]));
function temp(t){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'belt-encrypted-canary-test-'));
  t.after(()=>{assert.equal(path.dirname(root),parent);assert.equal(fs.realpathSync(root),root);fs.rmSync(root,{recursive:true,maxRetries:0});});return root;}
test('production encryption -> packet -> exact offline transport -> local decryption',()=>{
  const calls=[];calls.push('upload');const downloaded=clone();calls.push('download');
  const result=p.confirmTransfer('success','7','b'.repeat(64),downloaded,expected,pem,pins,run);
  assert.deepEqual(calls,['upload','download']);assert.equal(result.ownerDecryption,'pending');assert.equal(result.acceptanceCertified,false);
  assert.equal(p.decryptCanary(downloaded,expected,pem,pins,run,fixture.privateKey).status,'PASS');
  assert.ok(!packet['evidence.sealed.json'].includes(Buffer.from('contains no credentials')));
  assert.deepEqual(Object.keys(packet),['evidence.sealed.json','integrity.json']);
});
test('incorrect owner key rejected; authenticated ciphertext modification rejected',()=>{
  assert.throws(()=>p.decryptCanary(packet,expected,pem,pins,run,wrongFixture.privateKey),/local_key_identity/);
  const changed=clone(),e=JSON.parse(changed['evidence.sealed.json']);const data=Buffer.from(e.data,'base64');data[0]^=1;e.data=data.toString('base64');
  const bytes=Buffer.from(JSON.stringify(e)+'\n');const changedPacket=p.packet(bytes,sha(bytes),pem,pins,run);
  assert.throws(()=>p.decryptCanary(changedPacket,sha(changedPacket['integrity.json']),pem,pins,run,fixture.privateKey));
});
test('independently supplied recipient fingerprints required before encryption/packet preparation',()=>{
  for(const delta of [{pemSha256:'0'.repeat(64)},{spkiSha256:'0'.repeat(64)}])assert.throws(()=>p.makeCanary(pem,{...pins,...delta},run));
  assert.throws(()=>p.makeCanary(Buffer.from('-----BEGIN PRIVATE KEY-----'),pins,run));
});
test('plaintext, extra envelope fields, wrong algorithm, wrong recipient and malformed base64 rejected',()=>{
  assert.throws(()=>p.packet(Buffer.from('plaintext credentials'),sha('plaintext credentials'),pem,pins,run));
  for(const delta of [{password:'synthetic-forbidden'},{algorithm:'none'},{recipientSha256:'0'.repeat(64)},{iv:'!!!!'},{tag:''},{key:'YQ=='},{data:''}]){
    const bytes=Buffer.from(JSON.stringify({...JSON.parse(packet['evidence.sealed.json']),...delta})+'\n');
    assert.throws(()=>p.packet(bytes,sha(bytes),pem,pins,run));
  }
});
test('metadata is an exact nonsecret allowlist; stale run/commit/source and altered retention reject',()=>{
  const m=JSON.parse(packet['integrity.json']);assert.deepEqual(Object.keys(m),['schema',...Object.keys(run),'retentionDays','recipientPemSha256','recipientSpkiSha256','sealedSha256','sealedBytes']);assert.equal(m.retentionDays,7);
  for(const delta of [{retentionDays:90},{password:'never_public'},{runId:'22222'},{commit:'c'.repeat(40)}]){
    const changed=clone();changed['integrity.json']=Buffer.from(JSON.stringify({...m,...delta})+'\n');
    assert.throws(()=>p.verifyPacket(changed,sha(changed['integrity.json']),pem,pins,run));
  }
  for(const delta of [{runId:'../private'},{runAttempt:'1\nSECRET=x'},{sourceSha256:'0'.repeat(64)},{repository:'other/private'}])assert.throws(()=>p.makeCanary(pem,pins,{...run,...delta}));
});
test('failed, cancelled, missing or uncertain upload acknowledgement blocks readback PASS; no retry',()=>{
  for(const outcome of ['failure','cancelled','skipped','',undefined])assert.throws(()=>p.confirmTransfer(outcome,'7','b'.repeat(64),null,expected,pem,pins,run),/upload_unconfirmed_no_retry/);
  assert.throws(()=>p.confirmTransfer('success','','b'.repeat(64),packet,expected,pem,pins,run));
  assert.throws(()=>p.confirmTransfer('success','7','not-digest',packet,expected,pem,pins,run));
});
test('changed, incomplete or unrelated downloaded files and digest mismatches cannot PASS',()=>{
  assert.throws(()=>p.verifyPacket({...packet,'private.log':Buffer.from('secret')},expected,pem,pins,run));
  assert.throws(()=>p.verifyPacket({'integrity.json':packet['integrity.json']},expected,pem,pins,run));
  assert.throws(()=>p.verifyPacket(packet,'0'.repeat(64),pem,pins,run));
  const changed=clone();changed['evidence.sealed.json'][100]^=1;assert.throws(()=>p.verifyPacket(changed,expected,pem,pins,run));
});
test('actual directory gate rejects extra files, hardlinks and redirected ancestry',t=>{
  const root=temp(t),directory=path.join(root,'download');fs.mkdirSync(directory);
  for(const [name,bytes]of Object.entries(packet))fs.writeFileSync(path.join(directory,name),bytes);
  assert.equal(p.verifyPacket(p.assertExactDirectory(directory),expected,pem,pins,run).metadataSha256,expected);
  const extra=path.join(directory,'authorization.json');fs.writeFileSync(extra,'private');assert.throws(()=>p.assertExactDirectory(directory));fs.unlinkSync(extra);
  fs.linkSync(path.join(directory,'evidence.sealed.json'),path.join(root,'linked'));assert.throws(()=>p.assertExactDirectory(directory));fs.unlinkSync(path.join(root,'linked'));
  const redirect=path.join(root,'redirect');fs.symlinkSync(directory,redirect,process.platform==='win32'?'junction':'dir');assert.throws(()=>p.assertExactDirectory(redirect));fs.unlinkSync(redirect);
});
test('real CLI failure paths expose only constant sanitized HOLD and native exit 2',()=>{
  for(const [mode,env]of [['verify-local',{GITHUB_ACTIONS:'true'}],['invalid-mode',{GITHUB_ACTIONS:'true'}]]){
    const result=spawnSync(process.execPath,['development/stage-c-github-evidence.cjs',mode],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,...env,RECIPIENT_PUBLIC_PEM:'SENSITIVE_SENTINEL'}});
    assert.equal(result.status,2);assert.equal(result.stderr,'');assert.ok(result.stdout.startsWith('BELT_EVIDENCE=HOLD'));assert.ok(!result.stdout.includes('SENSITIVE_SENTINEL'));
  }
});
test('canary cannot claim acceptance or accept an acceptance payload as owner canary proof',()=>{
  assert.throws(()=>p.makeCanary(pem,pins,{...run,kind:'acceptance'}));
  assert.throws(()=>p.decryptCanary(packet,expected,pem,pins,{...run,kind:'acceptance'},fixture.privateKey));
});
test('Linux-only private staging refuses Windows before creating an artifact directory',t=>{
  const root=temp(t);
  if(process.platform!=='linux'){
    assert.throws(()=>p.writePacket(root,run,packet),/linux_staging_required/);assert.deepEqual(fs.readdirSync(root),[]);
  }else{
    const directory=p.writePacket(root,run,packet);assert.equal(fs.statSync(directory).mode&0o777,0o500);
    assert.equal(p.verifyPacket(p.assertExactDirectory(directory),expected,pem,pins,run).metadataSha256,expected);
    fs.chmodSync(directory,0o700);for(const name of p.files)fs.chmodSync(path.join(directory,name),0o600);
    assert.throws(()=>p.writePacket(root,run,packet));
  }
});
test('parsed inert workflow pins actions, exactly two upload paths, seven days and no secret/private-key transport',()=>{
  const text=fs.readFileSync('development/stage-c-github-evidence.workflow.yml.review','utf8'),workflow=yaml.parse(text),job=workflow.jobs.canary;
  assert.deepEqual(Object.keys(workflow.on),['workflow_dispatch']);assert.equal(workflow.permissions.contents,'read');assert.equal(workflow.permissions.actions,'read');assert.equal(job['timeout-minutes'],10);
  const uploads=job.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact@'));assert.equal(uploads.length,1);
  const step=uploads[0];assert.match(step.uses,/@[a-f0-9]{40}$/);assert.equal(step.with['retention-days'],7);assert.equal(step.with.overwrite,false);assert.equal(step.with['include-hidden-files'],false);assert.equal(step.with['if-no-files-found'],'error');
  assert.deepEqual(step.with.path.trim().split('\n').map(x=>path.posix.basename(x)),p.files);
  assert.ok(!step.with.path.includes('*'));assert.ok(step.if.includes("steps.packet.outputs.ready == 'true'"));
  const download=job.steps.find(s=>s.uses?.startsWith('actions/download-artifact@'));assert.match(download.uses,/@[a-f0-9]{40}$/);assert.equal(download.with['digest-mismatch'],'error');assert.ok(download.with['artifact-ids'].includes('steps.sealed.outputs.artifact-id'));
  assert.ok(!text.includes('secrets.'));assert.ok(!text.includes('GITHUB_STEP_SUMMARY'));assert.ok(!text.includes('continue-on-error'));assert.ok(!text.includes('verify-local'));assert.ok(!text.includes('createPrivateKey'));
  assert.ok(job.steps.at(-1).run.includes('exit 2'));assert.ok(!fs.existsSync('.github/workflows/stage-c-github-evidence.yml'));
});
