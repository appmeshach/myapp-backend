'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { checkTarget, helper, review } = require('./bindings.cjs');
const { history, platformObservationSql, postSql } = require('./catalog.cjs');
const { attachDiagnostic, processDetail } = require('./diagnostics.cjs');

const sourceRoot = review;
const sourceManifestHash = '0848562b65265385e88d14334f8eb92d0dd1ae369face97e0f686016f7fa2722';
const securityHash = '326ce4fbbed6e47cf382950773ce7bc61dc5d99216cf4fdf61bd6815d9082166';
const initializationPlanHash = 'f69fc8b0bf99faf27e0fc39ff795524e937536fa17215addc991dc5b93e7ce13';
const initializationSourcePath = 'inspection/files/006-00000000000001-auth-schema.sql';
const initializationImagePath = '/docker-entrypoint-initdb.d/init-scripts/00000000000001-auth-schema.sql';
const initializationSourceHash = '65a4a55ba3248716eb4946a8677be41c94bc90eafaa22c0eb95b09908f96fa4f';
const initializationCommit = 'b36165476f28c34448acbcc712a05d26213183ed';
const officialMigrationScript = '/docker-entrypoint-initdb.d/migrate.sh';
const officialMigrationScriptHash = 'eb6a57848a73dfbc3b8e40edbadcc7a933f1099ac62cef8c138a18115655b745';
const supautilsPolicy = { postgres: ['storage.buckets', 'storage.objects'] };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function parseDiagnosticOutput(bytes, operation) {
  if (!Buffer.isBuffer(bytes)) {
    const error = new TypeError('Diagnostic psql transport did not return bytes');
    attachDiagnostic(error, { operation, category: 'transport' }); throw error;
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch {
    const error = new Error('Diagnostic output is not valid UTF-8');
    attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
  }
  if (/\r(?!\n)/.test(text)) {
    const error = new Error('Diagnostic output has an invalid line ending');
    attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const markers = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].startsWith('BELT_SQLSTATE=') || lines[index].includes('BELT_SQLSTATE='))
      markers.push({ index, match: /^BELT_SQLSTATE=([0-9A-Z]{5})$/.exec(lines[index]) });
  }
  if (markers.length !== 1 || !markers[0].match || markers[0].index !== lines.length - 1) {
    const error = new Error('Diagnostic SQLSTATE record is missing, duplicated, malformed, or nonterminal');
    attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
  }
  const preceding = lines.slice(0, -1);
  const state = markers[0].match[1];
  if (state !== '00000' && preceding.length !== 0) {
    const error = new Error('Failed diagnostic SQL emitted an unexpected result row');
    attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
  }
  if (state !== '00000') {
    const error = new Error('Pinned platform observation failed');
    attachDiagnostic(error, { operation, category: 'sql', sqlstate: state }); throw error;
  }
  if (preceding.length !== 1) {
    const error = new Error('Pinned platform observation output shape differs');
    attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
  }
  try { return JSON.parse(preceding[0]); }
  catch (error) { attachDiagnostic(error, { operation, category: 'output_parse' }); throw error; }
}

function readPinned(name, hash) {
  const bytes = fs.readFileSync(path.join(sourceRoot, name));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, name);
  return bytes.toString('utf8');
}
function readSecurityProbe() {
  const bytes = fs.readFileSync(path.join(__dirname, 'platform-security-probes.candidate.sql'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), securityHash);
  return bytes.toString('utf8');
}

function splitSqlStatements(sql) {
  assert.equal(typeof sql, 'string');
  const statements = [];
  let current = '';
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith('--', i)) {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      current += ' ';
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      assert.equal(depth, 0, 'Unterminated initialization SQL comment');
      current += ' ';
      continue;
    }
    if (sql[i] === "'") {
      const escapeString = /[eE]$/.test(current) && (current.length === 1 || !/[A-Za-z0-9_$]/.test(current.at(-2)));
      current += sql[i++];
      let closed = false;
      while (i < sql.length) {
        const char = sql[i++];
        current += char;
        if (escapeString && char === '\\' && i < sql.length) current += sql[i++];
        else if (char === "'" && sql[i] === "'") current += sql[i++];
        else if (char === "'") { closed = true; break; }
      }
      assert.ok(closed, 'Unterminated initialization SQL string');
      continue;
    }
    if (sql[i] === '"') {
      current += sql[i++];
      let closed = false;
      while (i < sql.length) {
        const char = sql[i++];
        current += char;
        if (char === '"' && sql[i] === '"') current += sql[i++];
        else if (char === '"') { closed = true; break; }
      }
      assert.ok(closed, 'Unterminated initialization SQL identifier');
      continue;
    }
    const dollar = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
    if (dollar) {
      const tag = dollar[0];
      const end = sql.indexOf(tag, i + tag.length);
      assert.notEqual(end, -1, 'Unterminated initialization SQL dollar quote');
      current += sql.slice(i, end + tag.length);
      i = end + tag.length;
      continue;
    }
    if (sql[i] === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += sql[i++];
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function initializationAuthVersions(sql) {
  const candidates = splitSqlStatements(sql).filter(statement =>
    /\bINSERT\s+INTO\s+auth\s*\.\s*schema_migrations\b/i.test(statement));
  assert.equal(candidates.length, 1, 'Expected exactly one initialization auth.schema_migrations INSERT');
  const match = /^INSERT\s+INTO\s+auth\s*\.\s*schema_migrations\s*\(\s*version\s*\)\s*VALUES\s+([\s\S]+)$/i.exec(candidates[0]);
  assert.ok(match, 'Malformed initialization auth migration INSERT');
  const values = match[1];
  const versions = [];
  let offset = 0;
  const whitespace = () => { while (/\s/.test(values[offset] ?? '')) offset++; };
  while (offset < values.length) {
    whitespace();
    assert.equal(values[offset++], '(', 'Malformed initialization auth migration value');
    whitespace();
    assert.equal(values[offset++], "'", 'Auth migration version must be a quoted string');
    const start = offset;
    while (/[0-9]/.test(values[offset] ?? '')) offset++;
    const version = values.slice(start, offset);
    assert.match(version, /^[0-9]+$/, 'Malformed string migration version');
    assert.equal(values[offset++], "'", 'Malformed quoted auth migration version');
    whitespace();
    assert.equal(values[offset++], ')', 'Auth migration row must contain only version');
    versions.push(version);
    whitespace();
    if (offset === values.length) break;
    assert.equal(values[offset++], ',', 'Unexpected SQL in initialization auth migration INSERT');
    whitespace();
    assert.ok(offset < values.length, 'Trailing comma in initialization auth migration INSERT');
  }
  assert.ok(versions.length, 'Initialization auth migration INSERT is empty');
  assert.equal(new Set(versions).size, versions.length, 'Duplicate initialization auth migration version');
  return versions;
}

function compareC(left, right) { return left < right ? -1 : left > right ? 1 : 0; }

function deriveHistoryProfiles({ manifestBytes, initializationBytes, planBytes, storageTypesBytes,
  pins = { sourceManifestHash, initializationPlanHash, initializationSourceHash, initializationSourcePath,
    initializationImagePath, initializationCommit, officialMigrationScript, officialMigrationScriptHash } }) {
  assert.equal(digest(manifestBytes), pins.sourceManifestHash, 'Pinned platform source manifest changed');
  assert.equal(digest(planBytes), pins.initializationPlanHash, 'Reviewed platform initialization plan changed');
  assert.equal(digest(initializationBytes), pins.initializationSourceHash, 'Pinned Auth initialization source changed');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.ok(manifest && Array.isArray(manifest.entries), 'Malformed pinned platform source manifest');
  const seenPaths = new Set();
  for (const file of manifest.entries) {
    assert.ok(file && typeof file.path === 'string' && /^[a-f0-9]{64}$/.test(file.sha256), 'Malformed platform source entry');
    assert.ok(!seenPaths.has(file.path), 'Duplicate path in platform source manifest');
    seenPaths.add(file.path);
  }
  const initializationEntries = manifest.entries.filter(file => file.path === pins.initializationSourcePath);
  assert.equal(initializationEntries.length, 1, 'Auth initialization source absent or ambiguous in pinned inventory');
  assert.equal(initializationEntries[0].sha256, pins.initializationSourceHash,
    'Auth initialization source digest differs from pinned inventory');
  const plan = JSON.parse(planBytes.toString('utf8'));
  assert.equal(plan.pinnedSource?.commit, pins.initializationCommit);
  assert.equal(plan.pinnedSource?.migrationScript, pins.officialMigrationScript);
  assert.equal(plan.pinnedSource?.sha256, pins.officialMigrationScriptHash);
  assert.deepEqual(plan.sqlInventory, { initScripts: 5, migrations: 54, total: 59, manuallyExecutedSqlFiles: 0 });
  const imageEntries = plan.files.filter(file => file.imagePath === pins.initializationImagePath);
  assert.equal(imageEntries.length, 1, 'Auth initialization image path absent or ambiguous in reviewed composition');
  assert.deepEqual(imageEntries[0], { role: 'postgres', database: 'postgres', executor: pins.officialMigrationScript,
    imagePath: pins.initializationImagePath, sha256: pins.initializationSourceHash });

  const initialization = initializationAuthVersions(initializationBytes.toString('utf8'));
  assert.equal(initialization.length, 7, 'Initialization Auth history profile length changed');
  const auth = [];
  const storage = [[0, 'create-migrations-table']];
  for (const file of manifest.entries) {
    const authFile = /^auth\/migrations\/(\d+)_[^/]+\.up\.sql$/.exec(file.path);
    if (authFile) auth.push(authFile[1]);
    const storageFile = /^storage\/migrations\/tenant\/(\d+)-([^/]+)\.sql$/.exec(file.path);
    if (storageFile) storage.push([Number(storageFile[1]), storageFile[2]]);
  }
  assert.equal(auth.length, 75, 'Auth service migration profile length changed');
  for (const version of auth) assert.match(version, /^[0-9]+$/, 'Malformed Auth service migration filename version');
  assert.equal(new Set(auth).size, auth.length, 'Duplicate Auth service migration version');
  for (const version of initialization) assert.ok(!auth.includes(version), 'Initialization/Auth-service history overlap');
  auth.push(...initialization);
  auth.sort(compareC);
  storage.sort(([a], [b]) => a - b);
  assert.equal(new Set(storage.map(([id]) => id)).size, storage.length);
  assert.equal(auth.length, 82, 'Combined Auth history profile length changed');
  assert.ok(storage.length > 50, 'Pinned Storage migration profile is incomplete');
  const storageTypes = 'storage/src/internal/database/migrations/types.ts';
  const pinnedTypes = manifest.entries.find(file => file.path === storageTypes);
  assert.ok(pinnedTypes);
  assert.equal(digest(storageTypesBytes), pinnedTypes.sha256, 'Pinned Storage migration ID map changed');
  const catalog = storageTypesBytes.toString('utf8');
  const declared = Array.from(catalog.matchAll(/^  (?:'([^']+)'|([a-zA-Z0-9_]+)): (\d+),$/gm),
    ([, quoted, unquoted, id]) => [Number(id), quoted ?? unquoted]);
  assert.deepEqual(storage, declared, 'Pinned Storage filenames differ from official ID map');
  return { auth, storage, initializationAuth: initialization };
}

function historyProfiles() {
  const manifestBytes = fs.readFileSync(path.join(sourceRoot, 'platform-source-manifest.json'));
  const manifest = JSON.parse(readPinned('platform-source-manifest.json', sourceManifestHash));
  const init = manifest.entries.filter(file => file.path === initializationSourcePath);
  assert.equal(init.length, 1, 'Auth initialization source absent or ambiguous in pinned inventory');
  const initializationBytes = readPinned(initializationSourcePath, initializationSourceHash);
  const typesEntry = manifest.entries.find(file => file.path === 'storage/src/internal/database/migrations/types.ts');
  assert.ok(typesEntry);
  const storageTypesBytes = fs.readFileSync(path.join(sourceRoot, typesEntry.path));
  const planBytes = fs.readFileSync(path.join(__dirname, 'platform-initialization-plan.json'));
  return deriveHistoryProfiles({ manifestBytes, initializationBytes: Buffer.from(initializationBytes), planBytes,
    storageTypesBytes });
}

function assertHistoryRows(kind, rows, profiles) {
  assert.ok(Array.isArray(rows), 'Platform migration history is not an array');
  if (kind === 'storage') {
    history(kind, rows.map(row => row[1]), profiles.storage.map(row => row[1]));
    assert.deepEqual(rows, profiles.storage, 'Storage history ID mismatch');
    return true;
  }
  assert.equal(kind, 'auth', 'Unexpected service history');
  history(kind, rows, profiles.auth);
  return true;
}

function parseSupautilsMappings(maps) {
  assert.equal(typeof maps, 'string');
  const records = [];
  for (const line of maps.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^[0-9a-fA-F]+-[0-9a-fA-F]+\s+\S+\s+[0-9a-fA-F]+\s+\S+\s+\d+\s+(.*)$/.exec(line);
    if (!match) {
      if (line.includes('supautils.so')) throw new Error('Malformed Supautils memory mapping');
      continue;
    }
    const pathname = match[1];
    if (!pathname.includes('supautils.so')) continue;
    const deleted = pathname.endsWith(' (deleted)');
    const filePath = deleted ? pathname.slice(0, -' (deleted)'.length) : pathname;
    assert.ok(filePath === '/supautils.so' || filePath.endsWith('/supautils.so'),
      'Unexpected Supautils mapping pathname');
    records.push({ pathname, path: filePath, deleted });
  }
  assert.ok(records.length > 0, 'Supautils mapping is absent');
  assert.ok(!records.some(record => record.deleted), 'Deleted Supautils mapping is not permitted');
  const paths = [...new Set(records.map(record => record.path))];
  assert.equal(paths.length, 1, 'Expected one unique live Supautils absolute path');
  assert.ok(paths[0].startsWith('/'), 'Mapped Supautils library is not an absolute path');
  return { path: paths[0], records };
}

function parseSupautilsBinaryEvidence(stdout, expectedPath) {
  assert.ok(Buffer.isBuffer(stdout), 'Supautils inspection output must be bytes');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  assert.ok(!/\r(?!\n)/.test(text), 'Unexpected line ending in Supautils inspection output');
  const withoutCrlf = text.replace(/\r\n/g, '');
  assert.ok(!(/\r/.test(withoutCrlf) || (/\r\n/.test(text) && /\n/.test(withoutCrlf))),
    'Mixed Supautils inspection line endings are not permitted');
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
  assert.ok(lines.length >= 2 && lines.every(line => line.length > 0), 'Unexpected Supautils inspection output shape');
  const sha = /^([a-f0-9]{64})  (.+)$/.exec(lines[0]);
  assert.ok(sha, 'Malformed Supautils SHA-256 record');
  assert.equal(sha[2], expectedPath, 'Supautils SHA-256 record path differs from the mapped library');
  const tokens = [];
  for (const line of lines.slice(1)) {
    assert.match(line, /^[\t ]*[0-9a-fA-F]{2}(?:[\t ]+[0-9a-fA-F]{2})*[\t ]*$/, 'Malformed ELF byte row');
    tokens.push(...line.trim().split(/[\t ]+/));
  }
  assert.equal(tokens.length, 20, 'Expected exactly 20 ELF byte tokens');
  return { sha256: sha[1], header: tokens.join('').toLowerCase() };
}

function assertSupautilsMapping({ sessionPreload, configuredSuperuser, policy, maps, sha256, header }) {
  assert.equal(sessionPreload, 'supautils', 'Supautils is not active for the inspected backend');
  assert.equal(configuredSuperuser, 'supabase_admin', 'Supautils privileged extension owner differs');
  assert.deepEqual(JSON.parse(policy), supautilsPolicy, 'Supautils policy delegation exceeds approved scope');
  const mapped = parseSupautilsMappings(maps);
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.match(header, /^[a-f0-9]{40}$/);
  assert.equal(header.slice(0, 8), '7f454c46', 'Supautils file is not ELF');
  assert.equal(header.slice(8, 12), '0201', 'Supautils ELF is not 64-bit little-endian');
  assert.equal(header.slice(36, 40), '3e00', 'Supautils ELF machine is not AMD64');
  return { path: mapped.path, sha256, elfHeader: header };
}

function scopedPlatform({ api, target }) {
  checkTarget(target);
  const profiles = historyProfiles();

  const query = async (sql, signal) => {
    await api.ownedTarget(target, signal);
    return api.targetQuery(target, sql, signal);
  };

  async function diagnosticQuery(sql, operation, signal) {
    const identityOperation = operation.startsWith('post_replay_') ? 'post_replay_target_identity' : 'platform_target_identity';
    try { await api.ownedTarget(target, signal); }
    catch (error) {
      const detail = processDetail(error, identityOperation);
      attachDiagnostic(error, detail); throw error;
    }
    const statement = sql.trim().replace(/;+\s*$/, '') + ';';
    const script = '\\set ON_ERROR_STOP off\n\\set VERBOSITY verbose\n' + statement
      + '\n\\echo BELT_SQLSTATE=:SQLSTATE\n';
    let bytes;
    try {
      bytes = await api.psql(target.containerId, target.databaseName, 'supabase_admin',
        operation.startsWith('platform_catalog_') ? 'belt-platform-catalog' : 'belt-post-replay-catalog', script, signal);
    } catch (error) {
      const detail = processDetail(error, operation);
      attachDiagnostic(error, detail); throw error;
    }
    return parseDiagnosticOutput(bytes, operation);
  }

  async function changePassword(role, password, signal) {
    assert.ok(Object.values(helper).some(value => value.role === role));
    if (password !== null) assert.match(password, /^[a-f0-9]{48}$/);
    const cleared = password === null;
    const value = cleared ? 'NULL' : "'" + password + "'";
    const verify = cleared ? 'rolpassword IS NULL' : "rolpassword LIKE 'SCRAM-SHA-256$%'";
    let output;
    try {
      output = await query(
        'SET password_encryption = \'scram-sha-256\'; ALTER ROLE ' + role + ' PASSWORD ' + value
          + '; SELECT to_json((SELECT rolcanlogin AND ' + verify + ' FROM pg_authid'
          + " WHERE rolname='" + role + "'));", signal);
    } catch {
      // Transport failures can include SQL text. Keep it out of surfaced errors.
      throw new Error(cleared ? 'Role password retirement could not be verified'
        : 'Temporary role password provisioning could not be verified');
    }
    assert.equal(output, true, 'Scoped SCRAM role password state differs');
  }

  async function verifyHistory(kind, signal) {
    const sql = {
      auth: "SELECT coalesce(json_agg(version::text ORDER BY version::text COLLATE \"C\"),'[]'::json) FROM auth.schema_migrations",
      storage: "SELECT coalesce(json_agg(json_build_array(id,name) ORDER BY id),'[]'::json) FROM storage.migrations",
    }[kind];
    assert.ok(sql, 'Unexpected service history');
    const rows = await query(sql, signal);
    assertHistoryRows(kind, rows, profiles);
    return true;
  }

  async function observePlatform(signal) {
    const operationByField = {
      authOwner:'platform_catalog_auth_owner', storageOwners:'platform_catalog_storage_owners',
      storageRls:'platform_catalog_storage_rls', authUid:'platform_catalog_auth_uid',
      emailConfirmed:'platform_catalog_email_confirmed', authGrants:'platform_catalog_auth_grants',
      storageGrants:'platform_catalog_storage_grants', extension:'platform_catalog_extension',
      roles:'platform_catalog_roles', ledgerPresence:'platform_catalog_ledger_count',
      retiredServicePasswords:'platform_catalog_retired_passwords', beltRelations:'platform_catalog_belt_relations',
      beltTriggers:'platform_catalog_belt_triggers', beltPolicies:'platform_catalog_belt_policies', records:'platform_catalog_records',
    };
    const observed = {};
    for (const [field, sql] of Object.entries(platformObservationSql)) {
      const operation = operationByField[field];
      if (!operation) throw new Error('Unpinned platform catalog observation');
      const result = await diagnosticQuery(sql, operation, signal);
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || Object.keys(result).length !== 1 || !Object.hasOwn(result, field)) {
        const error = new Error('Platform catalog observation shape differs');
        attachDiagnostic(error, { operation, category: 'output_parse' }); throw error;
      }
      observed[field] = result[field];
    }
    return observed;
  }

  async function qualifySecurity(signal) {
    const mapSql = "SELECT json_build_object('pid',pg_backend_pid(),'maps',pg_read_file('/proc/'||pg_backend_pid()||'/maps'),"
      + "'sessionPreload',current_setting('session_preload_libraries'),"
      + "'configuredSuperuser',current_setting('supautils.privileged_extensions_superuser',true),"
      + "'policy',current_setting('supautils.policy_grants',true))";
    const mappingBytes = await api.psql(target.containerId, target.databaseName, 'supabase_admin',
      'belt-supautils-live-map', mapSql, signal);
    assert.ok(Buffer.isBuffer(mappingBytes));
    const mapping = JSON.parse(mappingBytes.toString('utf8').trim());
    assert.ok(Number.isSafeInteger(mapping.pid) && mapping.pid > 0);
    const { path: mappedPath } = parseSupautilsMappings(mapping.maps);
    const binary = await api.exec(target.containerId, ['/bin/sh', '-ec',
      'case "$1" in /*/supautils.so) ;; *) exit 73;; esac; test -f "$1"; sha256sum "$1"; od -An -tx1 -N20 "$1"',
      'belt-supautils', mappedPath], signal, { milliseconds: 8000, maxBytes: 4096 });
    const { sha256, header } = parseSupautilsBinaryEvidence(binary, mappedPath);
    const binaryEvidence = assertSupautilsMapping({ ...mapping, sha256, header });
    const sql = readSecurityProbe();
    await api.ownedTarget(target, signal);
    const prefix = '\\set belt_database ' + target.databaseName + '\n'
      + '\\set belt_system ' + target.systemIdentifier + '\n';
    const result = await api.psql(target.containerId, target.databaseName, 'postgres',
      'belt-platform-security', prefix + sql, signal);
    assert.equal(result.toString('utf8').trim(), 'true', 'Rolled-back Supautils probe did not pass');
    return { supautils: binaryEvidence };
  }

  return {
    provisionLogin: (role, password, signal) => changePassword(role, password, signal),
    retireLogin: (role, signal) => changePassword(role, null, signal),
    verifyHistory,
    qualifySecurity,
    observePlatform,
    observeReplay: signal => diagnosticQuery(postSql, 'post_replay_catalog_sql', signal),
  };
}

module.exports = { scopedPlatform, historyProfiles, initializationAuthVersions, deriveHistoryProfiles,
  assertHistoryRows, assertSupautilsMapping, parseSupautilsMappings, parseSupautilsBinaryEvidence,
  readSecurityProbe, securityHash, parseDiagnosticOutput };
