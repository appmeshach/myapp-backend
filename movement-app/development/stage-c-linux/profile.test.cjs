'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const p = require('./profile.cjs');
const list = require('./source-allowlist.json');
const profile = require('./runner-profile.json');
const canonical = x => Buffer.from(JSON.stringify(x, null, 2) + '\n');

test('actual allowlisted bytes and all 109 release mirrors match pinned composition', () => {
  assert.equal(p.verifyAllowlist(p.root, list, p.sha(canonical(list))).size, list.files.length);
  assert.ok(list.files.length>=154);
  const rows = p.baselinePlan(p.root, list);
  assert.equal(rows.length, 109);
  assert.deepEqual(rows.slice(-2).map(x => x.version), ['0109', '0110']);
  assert.ok(rows.every(x => !['0102', '0111'].includes(x.version) && !x.source.startsWith('.expo/')));
});
test('externally supplied digest and changed source hashes fail closed', () => {
  assert.throws(() => p.verifyAllowlist(p.root, list, '0'.repeat(64)), /external_allowlist_digest/);
  const changed = structuredClone(list); changed.files[0].sha256 = '0'.repeat(64);
  assert.throws(() => p.verifyAllowlist(p.root, changed), /source_digest/);
});
test('duplicates and extra private paths cannot enter synchronization list', () => {
  const changed = structuredClone(list); changed.files.push(changed.files[0]);
  assert.throws(() => p.verifyAllowlist(p.root, changed), /duplicate_source/);
  for (const name of ['.env', '.env.local', '.git/config', '.expo/cache.json',
    'receipts/000001.json', 'logs/acceptance.log', 'data/authorization.json',
    'data/checkpoint.mjs', 'data/docker-observations.json', 'data/database.vhdx',
    'data/identity.png', '../private.sql', '/private.sql', 'foo//bar.sql', 'foo/./bar.sql', 'C:/private.sql']) {
    assert.throws(() => p.publicPath(name), name);
  }
});
test('machine paths, literal credentials, signing keys and bearer-like tokens are rejected', () => {
  for (const value of ['C:/Users/test/private', '/run/desktop/mnt/host/c/test',
    'BELT-Evidence', '-----BEGIN PRIVATE KEY-----', 'postgresql://user:private@db/name',
    'ghp_' + 'a'.repeat(36), 'eyJ' + 'a'.repeat(20) + '.' + 'b'.repeat(20) + '.' + 'c'.repeat(20)]) {
    assert.throws(() => p.inspectText(Buffer.from(value)));
  }
  p.inspectText(Buffer.from("const url = `postgresql://user:${encodeURIComponent(password)}@socket-only.invalid/db`;"));
});
test('redirected source ancestor is rejected before reading its target', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belt-linux-source-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'real'));
  fs.writeFileSync(path.join(base, 'real', 'x.sql'), 'SELECT 1;');
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => p.readPlain(base, 'redirect/x.sql'), /redirected/);
  assert.equal(p.readPlain(base, 'real/x.sql').toString(), 'SELECT 1;');
});
test('RAM, Docker-drive disk and staging floors are preserved', () => {
  for (const phase of ['provision', 'storage', 'auth', 'database', 'services', 'staging']) {
    p.admission({ availableMiB: 16384, freeDockerMiB: 10240 }, phase);
    assert.throws(() => p.admission({ availableMiB: 643, freeDockerMiB: 32720 }, phase), /ram_admission/);
    assert.throws(() => p.admission({ availableMiB: 16384, freeDockerMiB: 5119 }, phase), /docker_disk_admission/);
  }
  assert.throws(() => p.admission({ availableMiB: 16384, freeDockerMiB: 10239 }, 'staging'));
});
test('missing Linux executable pins and altered image acquisition bindings block runtime', () => {
  assert.throws(() => p.assertRuntimeReady(profile), /linux_runtime_integration_pending/);
  const changed = structuredClone(profile); changed.runtimeReady = true;
  assert.throws(() => p.assertRuntimeReady(changed));
  changed.images.database.registryManifest = null;
  assert.throws(() => p.assertRuntimeReady(changed));
  assert.equal(Object.keys(profile.images).length, 6);
  for (const image of Object.values(profile.images)) assert.match(image.configImageId, /^sha256:[a-f0-9]{64}$/);
  assert.equal(profile.tools.deno.version, '2.1.4');
  assert.equal(profile.tools.node.version, '24.13.1');
});
test('existing production Stage C financial/lifecycle case order is retained', async () => {
  const d = '../../supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/';
  const lifecycle = fs.readFileSync(path.resolve(__dirname, d, 'lifecycle-suite.mjs'), 'utf8');
  assert.match(lifecycle, /runtime\.edgeRequest/); assert.match(lifecycle, /renderFundedDisclosure/);
  assert.match(lifecycle, /fundedAmountSql/); assert.match(lifecycle, /persistDisclosure/);
  assert.match(lifecycle, /runLifecycleSuite/);
  // Import a portable production module, without constructing a runtime.
  const order = lifecycle.match(/export const lifecycleCases = Object\.freeze\(\[([\s\S]*?)\]\)/)[1];
  assert.deepEqual([...order.matchAll(/'([^']+)'/g)].map(x => x[1]), [
    'restricted-publication-and-disclosure', 'exact-replay-and-proposal-binding',
    'routine-supersession-and-consent-race', 'materialization-and-funding',
    'safety-revocation-and-funded-preservation',
  ]);
  const sql = await import(require('node:url').pathToFileURL(path.resolve(__dirname, d, 'lifecycle-sql.mjs')).href);
  assert.equal(typeof sql.validateConfirmation, 'function');
});
test('workflow review draft is manual, source-only, least privilege and commit-pinned', () => {
  const text = fs.readFileSync(path.join(__dirname, 'workflow.yml.review'), 'utf8');
  assert.match(text, /workflow_dispatch:/); assert.doesNotMatch(text, /^  (?:push|pull_request|pull_request_target|schedule):/m);
  assert.match(text, /contents: read/); assert.match(text, /cancel-in-progress: false/);
  assert.match(text, /ubuntu-24\.04/); assert.match(text, /refs\/heads\/development\/stage-c-linux/);
  const uses = [...text.matchAll(/uses: ([^\s]+)@([^\s]+)/g)]; assert.equal(uses.length, 2);
  for (const row of uses) assert.match(row[2], /^[a-f0-9]{40}$/);
  assert.match(text, /APPROVED_SOURCE_SHA256/); assert.match(text, /package-manager-cache: false/);
  assert.match(text,/npm ci --ignore-scripts --no-audit --no-fund/);
  assert.doesNotMatch(text, /secrets\.|upload-artifact|download-artifact|docker (?:run|start|create)|continue\.cjs/);
});
test('preparation verifier has no execution, upload or database boundary', () => {
  const text = fs.readFileSync(path.join(__dirname, 'profile.cjs'), 'utf8');
  assert.doesNotMatch(text, /require\(['"](?:node:)?(?:child_process|https?|net)['"]\)|\bfetch\(/);
  assert.throws(() => p.main(['--execute', 'extra']), /preparation_only/);
});
