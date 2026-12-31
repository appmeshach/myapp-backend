'use strict';

// Preparation-only source verifier. No native execution, network or database API.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const forbidden = /(?:^|\/)(?:\.git|\.expo|node_modules|receipts|logs|evidence|snapshots|volumes)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|(?:authorization|checkpoint|attempt-pins|docker-observations|recovery)[^/]*\.(?:json|jsonl|ps1|cjs|mjs)$|\.(?:vhdx|dump|backup|tar|zip|pem|key|p12|jpg|jpeg|png|mp4)$/i;

function publicPath(relative) {
  assert.equal(typeof relative, 'string');
  assert.match(relative, /^[A-Za-z0-9_./-]+$/);
  assert.ok(!path.posix.isAbsolute(relative) && !relative.split('/').some(p => ['', '.', '..'].includes(p)));
  assert.ok(!forbidden.test(relative), 'private_or_machine_bound_path');
  return relative;
}
function readPlain(base, relative) {
  publicPath(relative);
  const file = path.resolve(base, relative);
  const resolvedBase = fs.realpathSync(base);
  assert.equal(path.resolve(base), resolvedBase, 'redirected_root');
  // Check every ancestor, including ancestors above the selected repository.
  for (let p = file;; p = path.dirname(p)) {
    const st = fs.lstatSync(p);
    assert.ok(!st.isSymbolicLink(), 'redirected_source');
    assert.equal(fs.realpathSync(p), p, 'redirected_ancestry');
    if (path.dirname(p) === p) break;
  }
  assert.ok(fs.statSync(file).isFile(), 'source_not_regular');
  return fs.readFileSync(file);
}
function inspectText(bytes) {
  const text = bytes.toString('utf8');
  assert.deepEqual(Buffer.from(text), bytes, 'source_not_utf8');
  // Boolean operands deliberately keep offending source/secret bytes out of
  // assertion serialization and the public offline-test log.
  assert.ok(!/[A-Za-z]:[\\/]+(?:Users|Windows)|\/run\/desktop\/mnt\/host\/|BELT-Evidence|docker_data\.vhdx/.test(text), 'machine_bound_content');
  assert.ok(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sb_secret_[A-Za-z0-9_]{20,})\b|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(text), 'credential_like_content');
  assert.ok(!/postgres(?:ql)?:\/\/[^\s'"`$]*:[^\s'"`$]+@/.test(text), 'literal_database_credential');
}
function verifyAllowlist(base, list, approvedDigest) {
  if (approvedDigest !== undefined) {
    assert.match(approvedDigest, /^[a-f0-9]{64}$/);
    assert.equal(sha(Buffer.from(JSON.stringify(list, null, 2) + '\n')), approvedDigest, 'external_allowlist_digest');
  }
  assert.equal(list.schema, 'BELT_STAGE_C_LINUX_SOURCE_V1');
  assert.equal(list.runtimeReady, false);
  const seen = new Set();
  for (const row of list.files) {
    assert.deepEqual(Object.keys(row), ['path', 'sha256']);
    publicPath(row.path); assert.ok(!seen.has(row.path), 'duplicate_source'); seen.add(row.path);
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    const bytes = readPlain(base, row.path);
    assert.equal(sha(bytes), row.sha256, 'source_digest'); inspectText(bytes);
  }
  // These preparation tools intentionally contain rejected-string fixtures and
  // scanner patterns; approve their exact bytes, not an arbitrary scanner bypass.
  const reviewNames = ['acceptance-driver.mjs','adapter.test.cjs','bindings.cjs','construction.cjs','dependencies.cjs','entry.cjs','installation-profile.mjs','linux-evidence.mjs','pending-guard.cjs','platform-history.json','platform-plan.json','private-evidence.cjs','profile.cjs','profile.test.cjs','reused-operations.cjs','role-setup.sql','runner-profile.json','runtime.mjs','workflow.yml.review'];
  assert.deepEqual(list.reviewFiles.map(row => row.path), reviewNames.map(name => 'development/stage-c-linux/' + name));
  for (const row of list.reviewFiles) {
    assert.deepEqual(Object.keys(row), ['path', 'sha256']);
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.equal(sha(readPlain(base, row.path)), row.sha256, 'review_tool_digest');
  }
  assert.ok(seen.size > 0);
  return seen;
}
function baselinePlan(base, list) {
  const compositionPath = 'supabase/tests/fixtures/0110_belt_pricing_composition.json';
  const bytes = readPlain(base, compositionPath);
  assert.equal(sha(bytes), 'f26fc747f3df5d0a21c568a51467a3f9080bb0f96c7100ff09250023359767d8');
  const composition = JSON.parse(bytes);
  assert.equal(composition.entries.length, 109); assert.deepEqual(composition.reserved, ['0102']);
  const byPath = new Map(list.files.map(row => [row.path, row.sha256]));
  const versions = new Set();
  return composition.entries.map(row => {
    assert.ok(!versions.has(row.version)); versions.add(row.version);
    assert.ok(!['0102', '0111'].includes(row.version), 'reserved_release_slot');
    const source = publicPath(row.mirror ?? row.path);
    assert.equal(byPath.get(source), row.sha256, 'migration_not_allowlisted');
    assert.equal(sha(readPlain(base, source)), row.sha256, 'migration_mirror_changed');
    return { version: row.version, source, sha256: row.sha256 };
  });
}
function admission({ availableMiB, freeDockerMiB }, phase) {
  const floors = { provision: 1920, storage: 1920, auth: 1728, database: 1536, services: 2368, staging: 2368 };
  assert.ok(Object.hasOwn(floors, phase));
  if(!Number.isSafeInteger(availableMiB)||availableMiB<floors[phase])throw Object.assign(new Error('ram_admission'),{category:'resource_admission',required:floors[phase],observed:Number.isSafeInteger(availableMiB)?availableMiB:null});
  const diskFloor=phase==='staging'?10240:5120;
  if(!Number.isSafeInteger(freeDockerMiB)||freeDockerMiB<diskFloor)throw Object.assign(new Error('docker_disk_admission'),{category:'resource_admission',required:diskFloor,observed:Number.isSafeInteger(freeDockerMiB)?freeDockerMiB:null});
}
function assertRuntimeReady(profile, externallyApprovedTools) {
  // A local metadata flag cannot grant execution. The fresh owner's canonical
  // record (externally digest-bound) must supply every acquired Linux tool pin.
  assert.ok(externallyApprovedTools,'linux_runtime_integration_pending');
  for (const image of Object.values(profile.images)) {
    assert.match(image.registryManifest ?? '', /^.+@sha256:[a-f0-9]{64}$/);
  }
  for (const name of ['node','deno','docker']) {const tool=externallyApprovedTools[name];assert.match(tool?.sha256??'',/^[a-f0-9]{64}$/);assert.equal(tool.version,profile.tools[name].version);}
}
function main(args = process.argv.slice(2)) {
  assert.ok(args.length <= 1, 'preparation_only');
  const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'source-allowlist.json')));
  const profile = JSON.parse(fs.readFileSync(path.join(__dirname, 'runner-profile.json')));
  const files = verifyAllowlist(root, list, args[0]);
  const migrations = baselinePlan(root, list);
  console.log('BELT_STAGE_C_LINUX_SOURCE=PASS files=' + files.size + ' schemaSources=' + migrations.length + ' runtime=HOLD preparation_only=yes');
  return { files, migrations, profile };
}
if (require.main === module) {
  try { main(); } catch { console.error('BELT_STAGE_C_LINUX_SOURCE=HOLD check=source_profile no_execution=yes'); process.exitCode = 2; }
}
module.exports = { publicPath, readPlain, inspectText, verifyAllowlist, baselinePlan, admission, assertRuntimeReady, main, sha, root };
