'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const release = path.resolve(__dirname, '../release-candidates/pricing-policy-v04');
const sourcePin = '87811797807b0fb7a4035228cdbce38715019632c5a5d23db909f1e2bab42f44';
const boundary = '-- 0073 fixtures reuse the reviewed 0072 trusted endpoint/route/offer setup.';

function render({ database, cluster, mode }) {
  assert.match(database, /^belt_b1_[a-f0-9]{24}$/);
  assert.match(cluster, /^[1-9][0-9]{0,19}$/);
  assert.ok(['legacy-first', 'consent', 'materialized'].includes(mode));
  const fixture = fs.readFileSync(path.join(__dirname, '0074_trusted_financial_proposal_issuer_test.sql'));
  assert.equal(sha(fixture), sourcePin);
  const source = fixture.toString('utf8').split(boundary);
  assert.equal(source.length, 2);
  const dataset = fs.readFileSync(path.join(release, 'b2-fixture-extract.json'));
  const build = fs.readFileSync(path.join(release, 'b2-fixture-producer.cjs'));
  const regression = fs.readFileSync(path.join(__dirname, 'belt_b2_publication.integration.sql'), 'utf8');
  return [
    '\\set ON_ERROR_STOP on',
    "SET statement_timeout='10s';",
    `DO $$ BEGIN IF current_database() IS DISTINCT FROM '${database}' OR inet_server_addr() IS NOT NULL`,
    ` OR (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) IS DISTINCT FROM '${cluster}'`,
    " THEN RAISE EXCEPTION 'B2 qualification target mismatch'; END IF; END $$;",
    `\\set mode ${mode}`,
    `\\set build_sha256 ${sha(build)}`,
    `\\set dataset_sha256 ${sha(dataset)}`,
    `\\set dataset_bytes ${dataset.length}`,
    source[0],
    regression,
  ].join('\n');
}

if (require.main === module) {
  assert.equal(process.argv.length, 5, 'Required: exact disposable database, system identifier, regression mode');
  const [, , database, cluster, mode] = process.argv;
  process.stdout.write(render({ database, cluster, mode }));
}

module.exports = { render };
