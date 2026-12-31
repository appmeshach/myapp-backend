'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { sha } = require('./profile.cjs');

function noRedirect(filename) {
  const absolute = path.resolve(filename);
  for (let at = absolute;; at = path.dirname(at)) {
    const st = fs.lstatSync(at);
    assert.ok(!st.isSymbolicLink(), 'private_path_redirected');
    assert.equal(fs.realpathSync(at), at, 'private_ancestor_redirected');
    if (path.dirname(at) === at) break;
  }
  return absolute;
}
function ownedMode(stat, uid, mode) {
  assert.equal(stat.uid, uid, 'private_owner');
  assert.equal(stat.mode & 0o777, mode, 'private_permissions');
}
function assertPrivate(file, uid = process.getuid?.()) {
  assert.ok(Number.isSafeInteger(uid), 'linux_owner_observation_required');
  noRedirect(file);
  const st = fs.lstatSync(file); ownedMode(st, uid, st.isDirectory() ? 0o700 : 0o600);
  assert.ok(st.isDirectory() || st.isFile());
  if (st.isFile()) assert.equal(st.nlink, 1, 'private_file_linked');
  return st;
}
function createSession(parent, suffix) {
  assert.equal(process.platform, 'linux');
  assert.match(suffix, /^[a-f0-9]{24}$/);
  noRedirect(parent);
  const base = path.join(parent, 'belt-stage-c-linux-' + suffix);
  fs.mkdirSync(base, { mode: 0o700 }); // exclusive run fence; never recursive
  assertPrivate(base);
  const work = path.join(base, 'work'); fs.mkdirSync(work, { mode: 0o700 });
  const observed = fs.statSync(work);
  return { base, work, suffix, identity: { dev: observed.dev, ino: observed.ino, uid: observed.uid } };
}
function filesBeneath(root) {
  const files = [],links = new Map();
  function walk(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      assert.ok(name !== '.' && name !== '..');
      const file = path.join(directory, name), st = fs.lstatSync(file);
      assert.ok(!st.isSymbolicLink(), 'private_tree_redirected');
      if (st.isDirectory()) walk(file);
      else { assert.ok(st.isFile(), 'private_tree_special');files.push(file);
        const key=st.dev+':'+st.ino;const entry=links.get(key)??{count:0,links:st.nlink};entry.count++;links.set(key,entry); }
    }
  }
  walk(root);for(const entry of links.values())assert.equal(entry.count,entry.links,'private_link_outside_tree');return files;
}
function validateRecipient(recipientBytes,recipientSha256) {
  assert.equal(sha(recipientBytes), recipientSha256, 'recipient_binding');
  assert.ok(!recipientBytes.toString().includes('PRIVATE KEY'),'private_recipient_forbidden');
  const recipient = crypto.createPublicKey(recipientBytes);
  assert.equal(recipient.asymmetricKeyType, 'rsa');
  assert.ok(recipient.asymmetricKeyDetails.modulusLength >= 3072);
  return recipient;
}
function encryptEnvelope(payload, recipientBytes, recipientSha256) {
  const recipient=validateRecipient(recipientBytes,recipientSha256);
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const aad = Buffer.from('BELT_STAGE_C_PRIVATE_V1'); cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    return Buffer.from(JSON.stringify({ schema: aad.toString(), recipientSha256,
      algorithm: 'RSA-OAEP-SHA256+A256GCM',
      key: crypto.publicEncrypt({ key: recipient, oaepHash: 'sha256', padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, key).toString('base64'),
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') }) + '\n');
  } finally { key.fill(0); }
}
function sealSession(session, recipientBytes, recipientSha256) {
  assertPrivate(session.base); assertPrivate(session.work);
  const st = fs.statSync(session.work);
  assert.deepEqual({ dev: st.dev, ino: st.ino, uid: st.uid }, session.identity);
  const files = filesBeneath(session.work); let total = 0;
  const payload = files.map(filename => {
    const bytes = fs.readFileSync(filename); total += bytes.length;
    assert.ok(total <= 64 * 1024 ** 2, 'private_bundle_bound');
    return { path: path.relative(session.work, filename).split(path.sep).join('/'), sha256: sha(bytes), data: bytes.toString('base64') };
  });
  const bytes = encryptEnvelope(Buffer.from(JSON.stringify({ runId: session.suffix, files: payload })), recipientBytes, recipientSha256);
  const output = path.join(session.base, 'evidence.sealed.json');
  const fd = fs.openSync(output, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const dir = fs.openSync(session.base, 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  assertPrivate(output); assert.equal(sha(fs.readFileSync(output)), sha(bytes));
  return { path: output, sha256: sha(bytes) };
}
function removePlaintext(session) {
  // The resolved exact target stays inside its captured private run directory.
  assert.equal(path.dirname(path.resolve(session.work)), noRedirect(session.base));
  assert.equal(path.basename(session.work), 'work'); assertPrivate(session.work);
  const st = fs.statSync(session.work);
  assert.deepEqual({ dev: st.dev, ino: st.ino, uid: st.uid }, session.identity);
  filesBeneath(session.work); // reject redirection/special entries before removal
  const writable=directory=>{fs.chmodSync(directory,0o700);for(const name of fs.readdirSync(directory)){
    const file=path.join(directory,name);if(fs.lstatSync(file).isDirectory())writable(file);}};
  writable(session.work);
  fs.rmSync(session.work, { recursive: true, force: false, maxRetries: 0 });
  assert.equal(fs.existsSync(session.work), false);
}
function capturePrivateOutput(directory) {
  const file=path.join(directory,'private-runtime.log'),fd=fs.openSync(file,'wx',0o600);
  const stdout=process.stdout.write,stderr=process.stderr.write;let size=0,closed=false;
  const sink=(chunk,encoding,callback)=>{if(typeof encoding==='function')callback=encoding;
    const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk),typeof encoding==='string'?encoding:'utf8');
    if(size+bytes.length<=1048576){fs.writeSync(fd,bytes);size+=bytes.length;}if(callback)callback();return true;};
  process.stdout.write=sink;process.stderr.write=sink;
  return {report:line=>stdout.call(process.stdout,line),restore(){if(!closed){closed=true;process.stdout.write=stdout;process.stderr.write=stderr;fs.fsyncSync(fd);fs.closeSync(fd);}}};
}
function assertCleanupEvidence(root,runId,target,required) {
  const directory=path.join(root,'receipts',runId);noRedirect(directory);
  const records=fs.readdirSync(directory).filter(n=>/^\d{6}\.json$/.test(n)).map(name=>JSON.parse(fs.readFileSync(path.join(directory,name))));
  const eligible=records.filter(r=>r.stage==='cleanup-eligibility'&&r.status==='PASS');assert.equal(eligible.length,1,'cleanup_evidence_absent');
  const record=eligible[0];assert.equal(record.executionPlatform,'linux');assert.equal(record.runId,runId);
  for(const field of ['containerId','databaseOid','systemIdentifier'])assert.equal(record.target[field],target[field]);
  assert.deepEqual(record.casePasses.map(row=>row.name),required,'cleanup_cases_incomplete');
  const read=b=>{assert.equal(b.confirmed,true);assert.match(b.filename,/^\d{6}\.json$/);const bytes=fs.readFileSync(path.join(directory,b.filename));assert.equal(sha(bytes),b.sha256);return JSON.parse(bytes);};
  for(const item of record.casePasses){const r=read({filename:item.filename,sha256:item.receiptSha256,confirmed:true});assert.equal(r.case,item.name);assert.equal(r.status,'PASS');assert.equal(r.executionPlatform,'linux');assert.equal(r.runId,runId);
    assert.equal(r.targetId,target.containerId);assert.equal(r.databaseOid,target.databaseOid);assert.equal(r.systemIdentifier,target.systemIdentifier);}
  const lost=read(record.lostAckAttestation);assert.equal(lost.stage,'lost-ack-attestation');assert.equal(lost.status,'PASS');assert.equal(lost.runId,runId);assert.equal(lost.executionPlatform,'linux');
  assert.equal(lost.publishAttempts,1);assert.equal(lost.readbacks,1);assert.equal(lost.lostAcknowledgements,1);assert.equal(lost.incorrectPasswordRejected,true);
  return record;
}
module.exports = { noRedirect, ownedMode, assertPrivate, createSession, filesBeneath, validateRecipient,encryptEnvelope, sealSession, removePlaintext,capturePrivateOutput,assertCleanupEvidence };
