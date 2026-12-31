// Mechanical ESM representation of the byte-pinned approved classifier.
// Canonical build identity is still the original CommonJS file, read as DATA.
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const __filename=fileURLToPath(new URL('./belt-b2-approved-producer.cjs',import.meta.url));
const __dirname=path.dirname(__filename);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const datasetPath = path.join(__dirname, 'b2-fixture-extract.json');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const maxOutput = 16384;

function bindFixturePsql({ api, target, producerLogin, verifyTarget, signal }) {
  assert.match(target.containerId, /^[a-f0-9]{64}$/);
  assert.match(target.databaseName, /^belt_b1_[a-f0-9]{24}$/);
  assert.match(producerLogin, /^belt_b2_fixture_[a-z0-9_]{1,47}$/);
  assert.equal(typeof verifyTarget, 'function');
  return async sql => {
    signal?.throwIfAborted();
    await verifyTarget(target, signal);
    signal?.throwIfAborted();
    return api.exec(target.containerId, [
      '/usr/bin/env', '-i', 'PGCONNECT_TIMEOUT=5', 'PGOPTIONS=-c statement_timeout=15000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=18000',
      '/nix/var/nix/profiles/default/bin/psql', '-XqAtw', '--set=ON_ERROR_STOP=1',
      '--host=/belt-owned/socket', '--dbname=' + target.databaseName, '--username=' + producerLogin,
    ], signal, { input: producerIdentitySql(target, producerLogin) + sql + '\n', milliseconds: 20000, maxBytes: maxOutput });
  };
}

function producerIdentitySql(target, producerLogin) {
  assert.match(target.databaseName, /^belt_b1_[a-f0-9]{24}$/);
  assert.ok(Number.isSafeInteger(target.databaseOid) && target.databaseOid > 0);
  assert.match(producerLogin, /^belt_b2_fixture_[a-z0-9_]{1,47}$/);
  return `DO $belt$ BEGIN
  IF session_user IS DISTINCT FROM '${producerLogin}' OR current_user IS DISTINCT FROM session_user
    OR current_database() IS DISTINCT FROM '${target.databaseName}'
    OR (SELECT oid::bigint FROM pg_catalog.pg_database WHERE datname=current_database()) IS DISTINCT FROM ${target.databaseOid}::bigint
    OR inet_client_addr() IS NOT NULL OR current_setting('listen_addresses')<>''
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=session_user
      AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR NOT pg_catalog.pg_has_role(session_user,'belt_b2_producer','USAGE') THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='BELT producer connection identity mismatch';
  END IF;
END $belt$;\n`;
}

function parseOneResult(output) {
  assert.ok(Buffer.isBuffer(output) && output.length > 0 && output.length <= maxOutput,
    'Expected bounded PostgreSQL JSON output');
  const line = output.toString('utf8');
  assert.deepEqual(Buffer.from(line, 'utf8'), output, 'PostgreSQL returned invalid UTF-8');
  assert.match(line, /^\{[^\r\n]*\}\r?\n$/, 'Expected exactly one JSON result row');
  return JSON.parse(line);
}

function loadFixtureExtract(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxOutput);
  const json = bytes.toString('utf8');
  assert.deepEqual(Buffer.from(json, 'utf8'), bytes, 'Fixture dataset is not UTF-8');
  const dataset = JSON.parse(json);
  assert.equal(dataset.schema, 'belt_fixture_json_v1');
  assert.equal(dataset.version, 'belt-b2-isolated-corridor-v1');
  assert.equal(dataset.scope, 'isolated_fixture');
  assert.deepEqual(dataset.geographicEvents, []);
  return dataset;
}

function classifyFixture(dataset, context) {
  assert.equal(context.route_shape_format, 'geojson_linestring_v1');
  assert.equal(context.route_order, 'forward');
  assert.deepEqual(context.route_shape, dataset.route, 'Trusted route differs from the isolated fixture');
  const start = context.requester_origin_position_along_route_meters;
  const end = context.requester_destination_position_along_route_meters;
  assert.ok(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start);
  const [from, to] = dataset.qualifiedIntervalMeters;
  assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= start && to <= end && to > from,
    'Trusted match does not contain the approved synthetic interval');
  assert.ok(Number.isSafeInteger(context.calculated_route_shape_length_meters)
    && end <= context.calculated_route_shape_length_meters, 'Trusted route length differs from the matched interval');
  return { distance: to - from, events: [] };
}

// executeSql is a pre-admitted, bounded psql connection using the approved
// dedicated login. It must return the exact -XqAt stdout or reject on failure.
// No network, connection discovery, implicit retry or subprocess is done here.
async function publishFixtureQuote({ approvalId, executeSql, datasetBytes = fs.readFileSync(datasetPath) }) {
  assert.match(approvalId, uuid);
  assert.equal(typeof executeSql, 'function');
  const dataset = loadFixtureExtract(datasetBytes);
  const localDatasetHash = sha256(datasetBytes);
  const buildHash = sha256(fs.readFileSync(__filename));
  const approved = parseOneResult(await executeSql(
    `SELECT public.get_belt_b2_classification_context('${approvalId}'::uuid);`));
  assert.equal(approved.scope, 'isolated_fixture');
  assert.equal(approved.buildSha256, buildHash, 'Unapproved classifier build');
  assert.equal(approved.datasetVersion, dataset.version);
  assert.equal(approved.datasetSha256, localDatasetHash, 'Loaded dataset does not match approval');
  const context = approved.classification;
  const { distance } = classifyFixture(dataset, context);
  const matchId = context.route_match_evidence_id;
  const routeId = context.route_evidence_id;
  const matchVersion = context.route_match_evidence_version;
  const routeVersion = context.route_evidence_version;
  assert.match(matchId, uuid);
  assert.match(routeId, uuid);
  assert.ok(Number.isInteger(matchVersion) && matchVersion > 0 && matchVersion <= 2147483647);
  assert.ok(Number.isInteger(routeVersion) && routeVersion > 0 && routeVersion <= 2147483647);
  assert.match(localDatasetHash, shaPattern);
  const result = parseOneResult(await executeSql(
    'SELECT pg_catalog.row_to_json(q) FROM public.publish_belt_b2_quote_for_server(' +
    `'${approvalId}'::uuid,'${buildHash}','${localDatasetHash}',` +
    `'${matchId}'::uuid,${matchVersion},'${routeId}'::uuid,${routeVersion},${distance}::bigint,'[]'::jsonb) q;`));
  assert.match(result.quote_id, uuid);
  assert.ok(Number.isInteger(result.quote_version) && result.quote_version > 0);
  assert.ok(Date.parse(result.quote_expires_at) > Date.parse(result.quote_created_at));
  return result;
}

export {bindFixturePsql,producerIdentitySql,publishFixtureQuote,classifyFixture,loadFixtureExtract,parseOneResult};
