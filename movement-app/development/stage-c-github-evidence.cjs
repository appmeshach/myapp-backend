'use strict';
// Thin artifact/canary boundary. No upload client, acceptance runner or key generation.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const privacy=require('./stage-c-linux/private-evidence.cjs');
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const prerequisitePath=path.join(__dirname,'stage-c-linux-prerequisites.cjs');
assert.equal(sha(fs.readFileSync(prerequisitePath)),'bf07cc1d2a27f65191bee18d00becede6fa607027f6464d0eddf97dee600cd51','prerequisite_source_binding');
const {approvedAdapter,publicRecipient}=require(prerequisitePath);
const files=['evidence.sealed.json','integrity.json'];
const encode=value=>Buffer.from(JSON.stringify(value)+'\n');
const hash=value=>assert.match(value,/^[a-f0-9]{64}$/);
function context(value){
  assert.deepEqual(Object.keys(value),['repository','commit','runId','runAttempt','sourceSha256','kind']);
  assert.equal(value.repository,'appmeshach/myapp-backend');assert.match(value.commit,/^[a-f0-9]{40}$/);
  for(const key of ['runId','runAttempt'])assert.match(value[key],/^[1-9][0-9]{0,19}$/);
  assert.equal(value.sourceSha256,approvedAdapter);assert.ok(['canary','acceptance'].includes(value.kind));
  return value;
}
function base64(value,size){assert.equal(typeof value,'string');const b=Buffer.from(value,'base64');assert.equal(b.toString('base64'),value);if(size!==undefined)assert.equal(b.length,size);return b;}
function envelope(bytes,pem,pins){
  assert.ok(bytes.length>0&&bytes.length<=128*1024**2,'envelope_size');
  const recipient=publicRecipient(pem,pins.pemSha256,pins.spkiSha256);
  const e=JSON.parse(bytes);assert.deepEqual(bytes,encode(e),'envelope_canonical');
  assert.deepEqual(Object.keys(e),['schema','recipientSha256','algorithm','key','iv','tag','data']);
  assert.equal(e.schema,'BELT_STAGE_C_PRIVATE_V1');assert.equal(e.algorithm,'RSA-OAEP-SHA256+A256GCM');
  assert.equal(e.recipientSha256,recipient.pemSha256);
  base64(e.key,recipient.bits/8);base64(e.iv,12);base64(e.tag,16);assert.ok(base64(e.data).length>0);
  return e;
}
function packet(bytes,expectedSealedSha256,pem,pins,run){
  context(run);hash(expectedSealedSha256);assert.equal(sha(bytes),expectedSealedSha256,'sealed_readback');envelope(bytes,pem,pins);
  const metadata=encode({schema:'BELT_STAGE_C_SEALED_ARTIFACT_V1',...run,retentionDays:7,
    recipientPemSha256:pins.pemSha256,recipientSpkiSha256:pins.spkiSha256,sealedSha256:expectedSealedSha256,sealedBytes:bytes.length});
  return {'evidence.sealed.json':bytes,'integrity.json':metadata};
}
function canaryPayload(run){return encode({schema:'BELT_NON_SENSITIVE_CANARY_V1',...context(run),message:'BELT synthetic evidence retrieval canary; contains no credentials or user data.'});}
function makeCanary(pem,pins,run){
  assert.equal(context(run).kind,'canary');publicRecipient(pem,pins.pemSha256,pins.spkiSha256);
  const sealed=privacy.encryptEnvelope(canaryPayload(run),pem,pins.pemSha256);
  return packet(sealed,sha(sealed),pem,pins,run);
}
function verifyPacket(downloaded,expectedMetadataSha256,pem,pins,run){
  assert.deepEqual(Object.keys(downloaded).sort(),[...files].sort(),'artifact_exact_files');hash(expectedMetadataSha256);
  assert.equal(sha(downloaded['integrity.json']),expectedMetadataSha256,'metadata_readback');
  const m=JSON.parse(downloaded['integrity.json']);
  const rebuilt=packet(downloaded['evidence.sealed.json'],m.sealedSha256,pem,pins,run);
  assert.deepEqual(downloaded['integrity.json'],rebuilt['integrity.json'],'metadata_exact_binding');
  return {metadataSha256:expectedMetadataSha256,sealedSha256:m.sealedSha256};
}
function confirmTransfer(outcome,artifactId,archiveDigest,downloaded,expected,pem,pins,run){
  assert.equal(outcome,'success','upload_unconfirmed_no_retry');assert.match(artifactId,/^[1-9][0-9]*$/);hash(archiveDigest);
  const binding=verifyPacket(downloaded,expected,pem,pins,run);
  return {status:'PASS',scope:'encrypted_artifact_readback_only',artifactId,archiveDigest,...binding,ownerDecryption:'pending',acceptanceCertified:false};
}
function decryptCanary(downloaded,expected,pem,pins,run,privateKey){
  assert.equal(run.kind,'canary');verifyPacket(downloaded,expected,pem,pins,run);
  const own=crypto.createPublicKey(privateKey);assert.equal(sha(own.export({type:'spki',format:'der'})),pins.spkiSha256,'local_key_identity');
  const e=envelope(downloaded['evidence.sealed.json'],pem,pins);
  const key=crypto.privateDecrypt({key:privateKey,oaepHash:'sha256',padding:crypto.constants.RSA_PKCS1_OAEP_PADDING},base64(e.key));
  try{const decipher=crypto.createDecipheriv('aes-256-gcm',key,base64(e.iv,12));
    decipher.setAAD(Buffer.from(e.schema));decipher.setAuthTag(base64(e.tag,16));
    const clear=Buffer.concat([decipher.update(base64(e.data)),decipher.final()]);
    try{assert.deepEqual(clear,canaryPayload(run),'canary_plaintext_binding');}finally{clear.fill(0);}
  }finally{key.fill(0);}
  return {status:'PASS',scope:'owner_local_canary_decryption_only',acceptanceCertified:false};
}
function assertExactDirectory(directory){
  privacy.noRedirect(directory);assert.deepEqual(fs.readdirSync(directory).sort(),[...files].sort(),'artifact_exact_files');
  const out={};for(const name of files){const filename=path.join(directory,name);privacy.noRedirect(filename);const st=fs.lstatSync(filename);
    assert.ok(st.isFile()&&st.nlink===1,'artifact_regular_unlinked_file');assert.ok(st.size<=128*1024**2);out[name]=fs.readFileSync(filename);}return out;
}
function writePacket(parent,run,payload){
  assert.equal(process.platform,'linux','linux_staging_required');privacy.noRedirect(parent);context(run);
  const directory=path.join(parent,`belt-stage-c-artifact-${run.runId}-${run.runAttempt}`);
  fs.mkdirSync(directory,{mode:0o700});privacy.assertPrivate(directory); // exclusive, no replacement
  for(const name of files){const fd=fs.openSync(path.join(directory,name),'wx',0o600);try{fs.writeFileSync(fd,payload[name]);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
  const fd=fs.openSync(directory,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const readback=assertExactDirectory(directory);for(const name of files)assert.deepEqual(readback[name],payload[name]);
  for(const name of files)fs.chmodSync(path.join(directory,name),0o400);fs.chmodSync(directory,0o500);
  return directory;
}
function envInputs(env){
  const run=context({repository:env.GITHUB_REPOSITORY,commit:env.GITHUB_SHA,runId:env.GITHUB_RUN_ID,runAttempt:env.GITHUB_RUN_ATTEMPT,sourceSha256:env.APPROVED_SOURCE_SHA256,kind:'canary'});
  const pins={pemSha256:env.APPROVED_RECIPIENT_PEM_SHA256,spkiSha256:env.APPROVED_RECIPIENT_SPKI_SHA256};
  const pem=Buffer.from(env.RECIPIENT_PUBLIC_PEM??'');publicRecipient(pem,pins.pemSha256,pins.spkiSha256);return {run,pins,pem};
}
async function localPassphrase(){
  assert.ok(process.env.GITHUB_ACTIONS!=='true'&&!process.env.CI&&process.stdin.isTTY,'owner_local_interactive_only');
  return new Promise((resolve,reject)=>{let text='';process.stderr.write('Local encrypted-key passphrase: ');process.stdin.setRawMode(true);process.stdin.resume();
    const finish=()=>{process.stdin.off('data',read);process.stdin.setRawMode(false);process.stdin.pause();process.stderr.write('\n');};
    const read=chunk=>{for(const c of chunk.toString()){if(c==='\r'||c==='\n'){finish();resolve(text);return;}if(c==='\u0003'){finish();reject(Error('cancelled'));return;}if(c==='\u007f'||c==='\b')text=text.slice(0,-1);else if(c>=' '&&text.length<1024)text+=c;}};process.stdin.on('data',read);});
}
async function cli(mode,args,env=process.env){
  if(mode==='verify-local'){
    assert.ok(!env.GITHUB_ACTIONS&&!env.CI&&process.stdin.isTTY,'owner_local_interactive_only');assert.equal(args.length,6);
    const [directory,pemPath,pemSha,spkiSha,metadataSha,keyPath]=args;
    for(const f of [pemPath,keyPath]){privacy.noRedirect(f);assert.ok(fs.lstatSync(f).isFile());}
    const downloaded=assertExactDirectory(directory);assert.equal(sha(downloaded['integrity.json']),metadataSha,'metadata_readback');
    const m=JSON.parse(downloaded['integrity.json']);const run=context(Object.fromEntries(['repository','commit','runId','runAttempt','sourceSha256','kind'].map(k=>[k,m[k]])));
    const keyBytes=fs.readFileSync(keyPath);assert.ok(keyBytes.length<32768&&keyBytes.toString().startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----'),'encrypted_local_private_key_required');
    let passphrase=await localPassphrase();let key;try{key=crypto.createPrivateKey({key:keyBytes,passphrase});}finally{keyBytes.fill(0);passphrase='';}
    const result=decryptCanary(downloaded,metadataSha,fs.readFileSync(pemPath),{pemSha256:pemSha,spkiSha256:spkiSha},run,key);
    console.log(JSON.stringify(result));return 0;
  }
  assert.equal(env.GITHUB_ACTIONS,'true','github_canary_only');assert.equal(process.platform,'linux','linux_staging_required');
  assert.ok(['prepare-canary','confirm-download'].includes(mode));assert.equal(args.length,0);
  hash(env.APPROVED_EVIDENCE_TOOL_SHA256);assert.equal(sha(fs.readFileSync(__filename)),env.APPROVED_EVIDENCE_TOOL_SHA256,'external_tool_digest');
  const {root,verifyAllowlist}=require('./stage-c-linux/profile.cjs');
  verifyAllowlist(root,JSON.parse(fs.readFileSync(path.join(__dirname,'stage-c-linux/source-allowlist.json'))),env.APPROVED_SOURCE_SHA256);
  const {run,pins,pem}=envInputs(env);
  if(mode==='prepare-canary'){
    const payload=makeCanary(pem,pins,run);writePacket(env.RUNNER_TEMP,run,payload);
    const metadataSha=sha(payload['integrity.json']);
    // Only fixed nonsecret output keys and validated hex are emitted.
    fs.appendFileSync(env.GITHUB_OUTPUT,`ready=true\nmetadata_sha256=${metadataSha}\n`);
    console.log('BELT_EVIDENCE=PASS scope=canary_sealed_only owner_decryption=pending');
  }else{
    assert.equal(env.UPLOAD_OUTCOME,'success','upload_unconfirmed_no_retry');
    const downloaded=assertExactDirectory(path.join(env.RUNNER_TEMP,`belt-stage-c-download-${run.runId}-${run.runAttempt}`));
    const result=confirmTransfer(env.UPLOAD_OUTCOME,env.ARTIFACT_ID,env.ARTIFACT_DIGEST,downloaded,env.EXPECTED_METADATA_SHA256,pem,pins,run);
    console.log(JSON.stringify(result));
  }
  return 0;
}
if(require.main===module)cli(process.argv[2],process.argv.slice(3)).then(code=>{process.exitCode=code;}).catch(()=>{
  console.log('BELT_EVIDENCE=HOLD category=evidence_gate no_retry=yes owner_decryption=unconfirmed');process.exitCode=2;
});
module.exports={files,context,envelope,packet,makeCanary,verifyPacket,confirmTransfer,decryptCanary,assertExactDirectory,writePacket,envInputs,cli};
