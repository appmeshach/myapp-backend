'use strict';
// Read-only prerequisite verification, separate from the immutable approved adapter.
// No installation, authorization, transfer, Docker execution or acceptance entry.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { validateRecipient } = require('./stage-c-linux/private-evidence.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const approvedAdapter = '1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe';

function archiveChecksum(bytes, checksumText, filename) {
  assert.match(filename, /^[a-zA-Z0-9._-]+$/);
  const matches = checksumText.trim().split(/\r?\n/).map(line => line.match(/^([a-f0-9]{64})\s+\*?(.+)$/))
    .filter(row => row && row[2] === filename);
  assert.equal(matches.length, 1, 'release_checksum_unique');
  assert.equal(sha(bytes), matches[0][1], 'release_archive_checksum');
  return matches[0][1];
}
function elfIdentity(header) {
  assert.ok(header.length >= 20, 'elf_header_incomplete');
  assert.equal(header.subarray(0, 4).toString('hex'), '7f454c46', 'elf_magic');
  assert.equal(header[4], 2, 'elf_class_64'); assert.equal(header[5], 1, 'elf_little_endian');
  assert.equal(header.readUInt16LE(18), 62, 'elf_machine_amd64');
  return 'linux/amd64 ELF64';
}
async function archiveMember(archive, member, tarExecutable) {
  assert.ok(!member.startsWith('/') && !member.split('/').some(x => ['..', '.', ''].includes(x)), 'archive_member_path');
  // Only the pre-existing host archiver runs; the downloaded ELF is streamed to a hash.
  return new Promise((resolve, reject) => {
    const child = spawn(tarExecutable, ['-xOf', archive, member], { shell: false, windowsHide: true });
    const digest = crypto.createHash('sha256'); let size = 0, head = Buffer.alloc(0), failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, 30000);
    child.stdout.on('data', bytes => { size += bytes.length; digest.update(bytes);
      if (head.length < 20) head = Buffer.concat([head, bytes]).subarray(0, 20); });
    child.stderr.resume(); child.on('error', () => { failed = true; });
    child.on('close', code => { clearTimeout(timer); try {
      assert.ok(!failed && code === 0, 'archive_member_read');
      resolve({ member, sha256: digest.digest('hex'), bytes: size, format: elfIdentity(head) });
    } catch (error) { reject(error); } });
  });
}
function npmIntegrityIndex(bytes) {
  const lock = JSON.parse(bytes); assert.equal(lock.lockfileVersion, 3, 'npm_lock_version');
  const rows = Object.entries(lock.packages).filter(([name]) => name).sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([name, record]) => {
      assert.equal(record.link, undefined, 'npm_link_forbidden');
      assert.ok(name.startsWith('node_modules/') && !name.split('/').includes('..'), 'npm_package_path');
      const url = new URL(record.resolved);
      assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, 'registry.npmjs.org');
      assert.equal(url.username + url.password + url.search + url.hash, '', 'npm_url_private_or_mutable');
      assert.match(record.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, 'npm_integrity_required');
      assert.equal(Buffer.from(record.integrity.slice(7), 'base64').length, 64, 'npm_integrity_length');
      return [name, record.version, record.resolved, record.integrity];
    });
  return { lockSha256: sha(bytes), packages: rows.length, integrityIndexSha256: sha(Buffer.from(JSON.stringify(rows))) };
}
function registryIdentity(manifestBytes, configBytes, expectedManifest, expectedConfig) {
  assert.equal('sha256:' + sha(manifestBytes), expectedManifest, 'registry_manifest_digest');
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.schemaVersion, 2); assert.ok(!manifest.manifests, 'registry_platform_manifest_required');
  assert.equal(manifest.config.digest, expectedConfig, 'registry_config_binding');
  assert.equal('sha256:' + sha(configBytes), expectedConfig, 'registry_config_digest');
  const config = JSON.parse(configBytes);
  assert.equal(config.os, 'linux'); assert.equal(config.architecture, 'amd64');
  return { manifestSha256: expectedManifest, configImageId: expectedConfig, platform: 'linux/amd64' };
}
async function inspectRegistry(image, request = fetch) {
  const match = image.registryManifest.match(/^(public\.ecr\.aws|ghcr\.io)\/([a-z0-9/-]+)@(sha256:[a-f0-9]{64})$/);
  assert.ok(match, 'official_registry_binding');
  const [, host, repository, digest] = match;
  const tokenUrl = host === 'ghcr.io' ? 'https://ghcr.io/token' : 'https://public.ecr.aws/token/';
  const url = new URL(tokenUrl); url.searchParams.set('service', host); url.searchParams.set('scope', `repository:${repository}:pull`);
  const get = (url, headers = {}) => request(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const tokenResponse = await get(url);
  assert.equal(tokenResponse.status, 200, 'registry_anonymous_token_http');
  const auth = await tokenResponse.json(), token = auth.token ?? auth.access_token;
  assert.equal(typeof token, 'string', 'registry_anonymous_token');
  // Anonymous registry bearer never leaves this function or enters evidence/logs.
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json' };
  const manifestResponse = await get(`https://${host}/v2/${repository}/manifests/${digest}`, headers);
  if (manifestResponse.status !== 200) return { status: 'HOLD', assertion: 'registry_manifest_http', httpStatus: manifestResponse.status };
  const bytes = Buffer.from(await manifestResponse.arrayBuffer());
  assert.equal('sha256:' + sha(bytes), digest, 'registry_manifest_digest');
  let manifest = JSON.parse(bytes), selectedDigest = digest, selectedBytes = bytes;
  if (manifest.manifests) {
    const selected = manifest.manifests.filter(x => x.platform?.os === 'linux' && x.platform?.architecture === 'amd64' && !x.platform.variant);
    assert.equal(selected.length, 1, 'registry_linux_amd64_unique');
    selectedDigest = selected[0].digest; assert.match(selectedDigest, /^sha256:[a-f0-9]{64}$/);
    const child = await get(`https://${host}/v2/${repository}/manifests/${selectedDigest}`, headers);
    assert.equal(child.status, 200, 'registry_selected_manifest_http');
    selectedBytes = Buffer.from(await child.arrayBuffer());
    assert.equal(selectedBytes.length, selected[0].size, 'registry_selected_size');
    assert.equal('sha256:' + sha(selectedBytes), selectedDigest, 'registry_selected_digest');
    manifest = JSON.parse(selectedBytes);
  }
  assert.match(manifest.config.digest, /^sha256:[a-f0-9]{64}$/);
  let configResponse = await get(`https://${host}/v2/${repository}/blobs/${manifest.config.digest}`, headers);
  if ([302, 307].includes(configResponse.status)) {
    const location = new URL(configResponse.headers.get('location'));
    assert.equal(location.protocol, 'https:'); assert.equal(location.username + location.password, '');
    assert.ok(location.hostname.endsWith('.cloudfront.net') || location.hostname.endsWith('.amazonaws.com') || location.hostname === 'pkg-containers.githubusercontent.com', 'registry_config_cdn');
    // Signed public-registry CDN URL stays memory-only. Never forward the bearer.
    configResponse = await get(location);
  }
  assert.equal(configResponse.status, 200, 'registry_config_http');
  const config = Buffer.from(await configResponse.arrayBuffer());
  const observed = registryIdentity(selectedBytes, config, selectedDigest, manifest.config.digest);
  const recognized = [digest, observed.configImageId].includes(image.configImageId);
  return { status: recognized ? 'PASS' : 'HOLD',
    assertion: recognized ? 'registry_chain_verified_runner_store_unverified' : 'unrecognized_approved_image_identity',
    registryManifest: image.registryManifest, indexOrManifestSha256: digest,
    ...observed, approvedDockerInspectId: image.configImageId, runnerImageStoreVerified: false };
}
function publicRecipient(bytes, expectedPemSha256, expectedSpkiSha256) {
  // Both fingerprints must arrive independently from the owner; never generate a keypair here.
  const key = validateRecipient(bytes, expectedPemSha256);
  const fingerprint = sha(key.export({ type: 'spki', format: 'der' }));
  assert.equal(fingerprint, expectedSpkiSha256, 'owner_spki_binding');
  return { pemSha256: expectedPemSha256, spkiSha256: fingerprint, bits: key.asymmetricKeyDetails.modulusLength };
}
function retrievalProof(bytes, expectedProofSha256, expected, now = Date.now()) {
  // Validate a separately reviewed real canary result. A fixture is NOT interface verification.
  assert.equal(sha(bytes), expectedProofSha256, 'retrieval_proof_digest');
  const r = JSON.parse(bytes);
  assert.deepEqual(Object.keys(r), ['schema','destinationUri','destinationIdentity','recipientSpkiSha256','canarySha256','canaryBytes',
    'privateAccessVerified','writeOnceVerified','exactReadbackVerified','ownerDecryptionConfirmed','verifiedAt','retainUntil']);
  assert.equal(r.schema, 'BELT_PRIVATE_RETRIEVAL_CANARY_V1');
  for (const k of ['destinationUri','destinationIdentity','recipientSpkiSha256','canarySha256','canaryBytes']) assert.equal(r[k], expected[k], 'retrieval_' + k);
  const destination = new URL(r.destinationUri);
  assert.equal(destination.protocol, 'sftp:'); assert.ok(destination.hostname);
  assert.equal(destination.username + destination.password + destination.search + destination.hash, '', 'retrieval_destination_secrets');
  assert.ok(destination.pathname.startsWith('/') && destination.pathname.length > 1);
  assert.ok(!decodeURIComponent(r.destinationUri).split('/').some(x => x === '..' || x === '.'), 'retrieval_destination_traversal');
  assert.match(r.destinationIdentity, /^ssh-hostkey-sha256:[A-Za-z0-9+/]{43}=?$/);
  for (const k of ['recipientSpkiSha256','canarySha256']) assert.match(r[k], /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(r.canaryBytes) && r.canaryBytes > 0);
  for (const k of ['privateAccessVerified','writeOnceVerified','exactReadbackVerified','ownerDecryptionConfirmed']) assert.equal(r[k], true, k);
  const verified = Date.parse(r.verifiedAt), retain = Date.parse(r.retainUntil);
  assert.ok(Number.isFinite(verified) && verified <= now && now - verified <= 86400000, 'retrieval_proof_stale');
  assert.ok(Number.isFinite(retain) && retain >= now + 86400000, 'retrieval_retention');
  return r;
}
function verifyRecord(root, record) {
  assert.equal(record.approvedAdapterSha256, approvedAdapter);
  assert.equal(sha(fs.readFileSync(path.join(root, 'development/stage-c-linux/source-allowlist.json'))), approvedAdapter);
  assert.deepEqual(npmIntegrityIndex(fs.readFileSync(path.join(root, 'package-lock.json'))), record.dependencies.npm);
  assert.equal(sha(fs.readFileSync(path.join(root, record.dependencies.denoLock.path))), record.dependencies.denoLock.sha256);
  assert.deepEqual(record.admission, { provisionStorageMiB: 1920, authMiB: 1728, databaseMiB: 1536, serviceOverlapMiB: 2368, runtimeDiskMiB: 5120, stagingDiskMiB: 10240 });
  assert.equal(record.runtimeReady, false); // no canary/runner evidence exists yet
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'development/stage-c-linux/runner-profile.json')));
  for (const [name, image] of Object.entries(record.images)) {
    assert.equal(profile.images[name].registryManifest.split('@')[1], 'sha256:' + image.indexSha256);
    assert.equal(profile.images[name].configImageId, 'sha256:' + image.indexSha256, 'approved_adapter_unchanged');
    for (const value of Object.values(image)) assert.match(value, /^[a-f0-9]{64}$/);
    assert.notEqual(image.indexSha256, image.configSha256, 'index_and_config_are_distinct');
  }
}
async function verifyVendor(root, cache, expected) {
  const base = path.join(root, 'supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4');
  const { exportLockedCache } = await import(pathToFileURL(path.join(base, 'local-vendor.mjs')));
  const vendor = await exportLockedCache(cache, null, JSON.parse(fs.readFileSync(path.join(base, 'deno.lock'))));
  const rows = vendor.files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.equal(rows.length, expected.files, 'vendor_file_count');
  assert.equal(sha(Buffer.from(JSON.stringify(rows))), expected.vendorManifestSha256, 'vendor_manifest_binding');
  assert.equal(sha(Buffer.from(JSON.stringify(vendor.imports))), expected.importsSha256, 'vendor_imports_binding');
  return { files: rows.length, vendorManifestSha256: expected.vendorManifestSha256 };
}
async function canonicalPublicCache(root, cache, expected) {
  // The original remote cache can contain cookie headers and timestamps. It is never
  // transferred. Only locked bodies + public source URL enter this portable cache.
  const { noRedirect } = require('./stage-c-linux/private-evidence.cjs'); noRedirect(cache);
  const base = path.join(root, 'supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4');
  const lock = JSON.parse(fs.readFileSync(path.join(base, 'deno.lock')));
  const { exportLockedCache } = await import(pathToFileURL(path.join(base, 'local-vendor.mjs')));
  await verifyVendor(root, cache, expected);
  const vendor = await exportLockedCache(cache, null, lock), required = new Map();
  for (const [pkg, record] of Object.entries(lock.jsr)) {
    const m = pkg.match(/^(@[a-z0-9-]+\/[a-z0-9-]+)@([0-9.]+)$/); assert.ok(m);
    required.set(`/${m[1]}/${m[2]}_meta.json`, record.integrity);
  }
  for (const file of vendor.files) required.set('/' + file.path.slice('vendor/'.length), file.sha256);
  const found = new Map();
  for (const name of fs.readdirSync(cache)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const filename = path.join(cache, name); noRedirect(filename); assert.ok(fs.lstatSync(filename).isFile());
    const bytes = fs.readFileSync(filename), marker = Buffer.from('\n// denoCacheMetadata='), at = bytes.lastIndexOf(marker);
    assert.ok(at >= 0, 'cache_metadata_missing');
    const meta = JSON.parse(bytes.subarray(at + marker.length)), url = new URL(meta.url);
    if (url.origin !== 'https://jsr.io' || url.username || url.password || url.search || url.hash || !required.has(url.pathname)) continue;
    assert.ok(!found.has(url.pathname), 'cache_duplicate_url');
    const body = bytes.subarray(0, at); assert.equal(sha(body), required.get(url.pathname), 'cache_locked_body');
    const canonicalUrl = 'https://jsr.io' + url.pathname;
    const content = Buffer.concat([body, marker, Buffer.from(JSON.stringify({url:canonicalUrl}))]);
    found.set(url.pathname, { name: sha(Buffer.from(canonicalUrl)), url: canonicalUrl, sha256: sha(content), content });
  }
  assert.equal(found.size, required.size, 'cache_locked_file_missing');
  const files = [...found.values()].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const treeSha256 = sha(Buffer.from(JSON.stringify(files.map(x=>[x.name,x.sha256]))));
  return { files, treeSha256 };
}
module.exports = { sha, approvedAdapter, archiveChecksum, archiveMember, elfIdentity, npmIntegrityIndex, registryIdentity, inspectRegistry, publicRecipient, retrievalProof, verifyRecord, verifyVendor, canonicalPublicCache };
