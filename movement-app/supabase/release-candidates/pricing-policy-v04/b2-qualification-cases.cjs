'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { render } = require('../../tests/render-b2-integration.cjs');
const { publishFixtureQuote } = require('./b2-fixture-producer.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const dataset = 'belt-b2-isolated-corridor-v1';
const producer = 'belt_b2_fixture_test';
const installRole = 'postgres';
const administrator = 'supabase_admin';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const integration = path.resolve(__dirname, '../../tests/belt_b2_publication.integration.sql');
const pause = 'SELECT pg_catalog.pg_sleep(5);';

function expectError(sql, message, state = '23514') {
  assert.match(state, /^[A-Z0-9]{5}$/);
  assert.match(message, /^[A-Za-z .-]+$/);
  assert.ok(!sql.includes('$expect$'));
  return `DO $expect$ BEGIN
    BEGIN
      ${sql}
      RAISE EXCEPTION 'Expected PostgreSQL rejection was absent';
    EXCEPTION WHEN SQLSTATE '${state}' THEN
      IF SQLERRM IS DISTINCT FROM '${message}' THEN RAISE; END IF;
    END;
  END $expect$;`;
}

function requireRow(expression) {
  return `DO $check$ BEGIN IF (${expression}) IS DISTINCT FROM true THEN
     RAISE EXCEPTION 'BELT B2 outcome did not match'; END IF; END $check$;`;
}

const precreateGroup = `CREATE ROLE belt_b2_producer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;`;
const activateProducer = `BEGIN;
CREATE ROLE ${producer} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2;
GRANT belt_b2_producer TO ${producer} WITH SET FALSE;
${requireRow(`pg_has_role('${producer}','belt_b2_producer','USAGE')
 AND NOT pg_has_role('${producer}','belt_b2_producer','SET')
 AND NOT EXISTS(SELECT FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r
   ON r.oid=m.roleid WHERE m.member='${producer}'::regrole AND r.rolname<>'belt_b2_producer')
 AND NOT has_schema_privilege('${producer}','private','USAGE')
 AND NOT has_schema_privilege('${producer}','public','CREATE')
 AND NOT has_table_privilege('${producer}','private.pricing_quotes','INSERT')
 AND NOT has_function_privilege('${producer}','public.record_pricing_quote_for_server(uuid,integer,text,numeric)','EXECUTE')
 AND NOT has_function_privilege('anon','public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)','EXECUTE')
 AND NOT has_function_privilege('authenticated','public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)','EXECUTE')
 AND NOT has_function_privilege('service_role','public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)','EXECUTE')
 AND has_function_privilege('${producer}','public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)','EXECUTE')
 AND has_function_privilege('service_role','public.record_pricing_quote_for_server(uuid,integer,text,numeric)','EXECUTE')`)}
COMMIT;`;

function seedSql(target, includeDataset) {
  const rendered = render({ database: target.databaseName, cluster: target.systemIdentifier, mode: 'consent' });
  const regression = fs.readFileSync(integration, 'utf8');
  const prefix = rendered.slice(0, rendered.indexOf(regression));
  assert.ok(prefix.endsWith('\n') && prefix.includes('CREATE TEMP TABLE pg_temp.snapshot_fixture'));
  const routeReference = "'0072-main-route'";
  assert.equal(prefix.split(routeReference).length,2);
  const freshFixture=prefix.replace(routeReference,routeReference+" || '-' || intent::text");
  const setup = regression.slice(regression.indexOf('INSERT INTO private.transport_geography_datasets'),
    regression.indexOf("SELECT set_config('belt_b2_test.approval'"));
  const approval = setup.indexOf('INSERT INTO private.belt_b2_classifier_approvals');
  assert.ok(approval > 0);
  return freshFixture + `
SELECT set_config('belt_b2_test.build_sha256', :'build_sha256', true) AS bound_build,
       set_config('belt_b2_test.dataset_sha256', :'dataset_sha256', true) AS bound_dataset,
       set_config('belt_b2_test.dataset_bytes', :'dataset_bytes', true) AS bound_bytes \\gset
${includeDataset ? setup : setup.slice(approval)}
SELECT jsonb_build_object('approval',a.id,'match',a.match_id,'matchVersion',a.match_version,
 'route',a.route_id,'routeVersion',a.route_version,'need',f.need,'intent',f.intent,'offer',f.movement_offer,
 'offerer',f.offerer,'requester',f.requester,'build',a.classifier_build_sha256,'dataset',a.dataset_sha256)
FROM pg_temp.snapshot_fixture f JOIN private.belt_b2_classifier_approvals a ON a.match_id=f.match_evidence;
COMMIT;\n`;
}

function fixture(raw) {
  const value = JSON.parse(raw.toString('utf8').trim());
  for (const key of ['approval','match','route','need','intent','offer','offerer','requester']) assert.match(value[key], uuid);
  for (const key of ['matchVersion','routeVersion']) assert.ok(Number.isSafeInteger(value[key]) && value[key] > 0 && value[key] <= 2147483647);
  for (const key of ['build','dataset']) assert.match(value[key], /^[a-f0-9]{64}$/);
  return value;
}

function arm(f) {
  return `SELECT pg_catalog.row_to_json(q) FROM public.publish_belt_b2_quote_for_server(
    '${f.approval}','${f.build}','${f.dataset}','${f.match}',${f.matchVersion},'${f.route}',${f.routeVersion},1583,'[]') q;`;
}

function legacy(f, alreadyAttested = false) {
  return `DO $legacy$ DECLARE g record; BEGIN
  PERFORM 1 FROM public.movement_needs WHERE id='${f.need}' FOR UPDATE;
  ${alreadyAttested ? `SELECT id AS pricing_geography_evidence_id,version AS pricing_geography_evidence_version INTO STRICT g
    FROM private.pricing_geography_evidence WHERE route_match_evidence_id='${f.match}';` :
    `SELECT * INTO STRICT g FROM public.record_pricing_geography_evidence_for_server(
      '${f.match}',${f.matchVersion},'${f.route}',${f.routeVersion},1583,'[]','test-classifier','v1','test-v1');`}
  SET LOCAL ROLE service_role;
  PERFORM public.record_pricing_quote_for_server(g.pricing_geography_evidence_id,g.pricing_geography_evidence_version,
    'trusted_server_result_infrastructure_v1',12345);
  RESET ROLE;
END $legacy$;`;
}

function graphSql(f) {
  return `SELECT jsonb_build_object(
   'quotes',(SELECT jsonb_agg(to_jsonb(q) ORDER BY q.version) FROM private.pricing_quotes q WHERE q.movement_need_id='${f.need}'),
   'geography',(SELECT jsonb_agg(to_jsonb(g) ORDER BY g.version) FROM private.pricing_geography_evidence g WHERE g.movement_need_id='${f.need}'),
   'attestations',(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.geography_id) FROM private.belt_b2_geography_attestations a WHERE a.approval_id='${f.approval}'),
   'proposals',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.version) FROM private.financial_proposals p
      JOIN private.pricing_quotes q ON q.id=p.pricing_quote_id WHERE q.movement_need_id='${f.need}')); `;
}

async function cases({ target, session, race, progress }) {
  const call = (sql, role = administrator, options) => session({ sql, role, ...options });
  const producerCall = sql => call(sql, producer);
  const parse = bytes => JSON.parse(bytes.toString('utf8').trim());
  const seed = async (includeDataset = false) => fixture(await call(seedSql(target, includeDataset)));
  const graph = async f => parse(await call(graphSql(f)));
  const conflict = 'Conflicting current pricing policy';
  const ineligible = 'BELT pricing dataset is not eligible';
  const oneQuote = async (f, amount, policy, priorGeography = 0) => {
    const history = await graph(f);
    assert.equal(history.quotes?.length, 1);
    assert.equal(history.quotes[0].seat_price_minor, amount);
    assert.equal(history.quotes[0].pricing_policy_version, policy);
    assert.equal(history.quotes[0].status, 'current');
    assert.equal(history.geography?.length, 1+priorGeography);
    assert.equal(history.geography.filter(e=>e.status==='current').length,1);
    assert.equal(history.attestations?.length ?? 0, policy === 'belt_pricing_v0_4' ? 1 : 0);
    return history;
  };
  for (const mode of ['legacy-first','consent','materialized']) {
    await progress('rollback-' + mode, async () => {
      const output = await call(render({ database: target.databaseName, cluster: target.systemIdentifier, mode }),
        administrator, { batch: true });
      assert.match(output.toString('utf8'), /(?:^|\n)BELT_B2_SQL_ROLLBACK_PASS\r?\n$/);
      await call(requireRow(`NOT EXISTS(SELECT FROM pg_roles WHERE rolname IN ('${producer}','belt_b2_fixture_other'))
        AND NOT EXISTS(SELECT FROM private.belt_b2_classifier_approvals)
        AND NOT EXISTS(SELECT FROM private.pricing_quotes)`));
    });
  }
  await progress('producer-login-privileges', async () => {
    await call(activateProducer);
    assert.deepEqual(parse(await producerCall('SELECT to_json(ARRAY[session_user,current_user]);')),[producer,producer]);
    await producerCall(`DO $role$ BEGIN
      BEGIN
        SET ROLE belt_b2_producer;
        RAISE EXCEPTION 'Producer could switch role';
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
      BEGIN
        SET SESSION AUTHORIZATION postgres;
        RAISE EXCEPTION 'Producer could switch session authorization';
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END $role$;`);
  });
  await progress('legacy-publishes-first', async () => {
    const f = await seed(true);
    await race({ holder: { sql: legacy(f), role: administrator },
      waiter: { sql: expectError(arm(f), conflict), role: producer }, pause });
    await oneQuote(f, 12345, 'trusted_server_result_infrastructure_v1');
  });
  await progress('v04-publishes-first', async () => {
    const f = await seed();
    await race({ holder: { sql: arm(f), role: producer },
      waiter: { sql: expectError(legacy(f, true), conflict), role: administrator }, pause });
    await oneQuote(f, 50000, 'belt_pricing_v0_4');
  });
  await progress('rollback-write-and-lost-ack', async () => {
    const f = await seed();
    await call(`SELECT * FROM public.record_pricing_geography_evidence_for_server(
      '${f.match}',${f.matchVersion},'${f.route}',${f.routeVersion},1583,'[]','test-classifier','before-b2','test-v1');`);
    const before = await graph(f);
    assert.equal(before.geography.length,1);
    assert.equal(before.geography[0].status,'current');
    await call(`CREATE FUNCTION private.b2_fixture_abort_write() RETURNS trigger LANGUAGE plpgsql AS $fault$
      BEGIN IF NEW.movement_need_id='${f.need}' THEN RAISE EXCEPTION USING
      ERRCODE='P0001', MESSAGE='Synthetic B2 write abort'; END IF; RETURN NEW; END $fault$;
      CREATE TRIGGER b2_fixture_abort_write BEFORE INSERT ON private.pricing_quotes FOR EACH ROW
      EXECUTE FUNCTION private.b2_fixture_abort_write();`);
    await producerCall(expectError(arm(f),'Synthetic B2 write abort','P0001'));
    assert.deepEqual(await graph(f), before);
    await call('DROP TRIGGER b2_fixture_abort_write ON private.pricing_quotes; DROP FUNCTION private.b2_fixture_abort_write();');
    const deliberatelyLost = Symbol();
    let calls = 0;
    await assert.rejects(publishFixtureQuote({ approvalId: f.approval, async executeSql(sql) {
      const out = await producerCall(sql);
      if (++calls === 2) throw deliberatelyLost;
      return out;
    } }), error => error === deliberatelyLost);
    const admitted = await oneQuote(f, 50000, 'belt_pricing_v0_4',1);
    const replay = await publishFixtureQuote({ approvalId: f.approval, executeSql: producerCall });
    assert.equal(replay.quote_id, admitted.quotes[0].id);
    assert.equal(replay.quote_version, admitted.quotes[0].version);
    assert.equal(Date.parse(replay.quote_expires_at), Date.parse(admitted.quotes[0].expires_at));
    assert.deepEqual(await graph(f), admitted);
  });
  function consent(f, q, requester = false) {
    const actor = requester ? f.requester : f.offerer;
    const rpc = requester ? `accept_my_financial_proposal_as_requester('${q.id}',${q.version})` :
      `accept_my_financial_proposal_as_offerer('${q.id}',${q.version},'${f.offer}')`;
    return `SET LOCAL ROLE authenticated;
      DO $actor$ BEGIN PERFORM set_config('request.jwt.claim.sub','${actor}',true);
      PERFORM public.${rpc}; END $actor$;
      RESET ROLE;`;
  }
  async function issue() {
    const f = await seed();
    const quote = parse(await producerCall(arm(f)));
    assert.match(quote.quote_id, uuid);
    assert.equal(quote.quote_version, 1);
    const snapshot = parse(await call(`SELECT row_to_json(x) FROM public.record_movement_context_snapshot_for_server('${f.offer}') x;`));
    assert.match(snapshot.snapshot_id, uuid);
    assert.equal(snapshot.snapshot_version, 1);
    const p = parse(await call(`SELECT row_to_json(x) FROM public.issue_financial_proposal_for_server(
      '${quote.quote_id}',${quote.quote_version},'${snapshot.snapshot_id}',${snapshot.snapshot_version}) x;`));
    assert.match(p.proposal_id, uuid);
    assert.equal(p.proposal_version, 1);
    return { f, p: { id: p.proposal_id, version: p.proposal_version } };
  }
  const revoke = `INSERT INTO private.belt_b2_dataset_safety_revocations(dataset_version,reason) VALUES('${dataset}','B2 qualification');`;
  const retire = `UPDATE private.transport_geography_datasets SET status='retired' WHERE transport_geography_version='${dataset}';`;
  await progress('consent-serializes-before-revocation', async () => {
    const {f,p} = await issue();
    await race({ holder: { sql: consent(f,p), role: administrator },
      waiter: { sql: revoke, role: administrator, rollback: true }, pause });
    const state = await graph(f);
    assert.ok(state.proposals[0].offering_accepted_at);
    assert.equal(state.quotes[0].seat_price_minor, 50000);
  });
  await progress('retirement-and-revocation-block-new-consent-and-materialization', async () => {
    const a = await issue();
    const b = await issue();
    await call('BEGIN; ' + consent(b.f,b.p) + ' COMMIT;');
    const before = [await graph(a.f),await graph(b.f)];
    const blocked = `DO $denied$ BEGIN
      BEGIN ${consent(a.f,a.p)} RAISE EXCEPTION 'Expected consent rejection absent';
      EXCEPTION WHEN check_violation THEN IF SQLERRM<>'${ineligible}' THEN RAISE; END IF; END;
      BEGIN ${consent(b.f,b.p,true)} RAISE EXCEPTION 'Expected materialization rejection absent';
      EXCEPTION WHEN check_violation THEN IF SQLERRM<>'${ineligible}' THEN RAISE; END IF; END;
      END $denied$;`;
    await call('BEGIN; ' + retire + blocked + ' ROLLBACK;');
    assert.deepEqual([await graph(a.f),await graph(b.f)], before);
    await race({ holder: { sql: revoke, role: administrator },
      waiter: { sql: blocked, role: administrator }, pause });
    assert.deepEqual([await graph(a.f),await graph(b.f)], before);
    await call(blocked);
    assert.deepEqual([await graph(a.f),await graph(b.f)], before);
  });
  await progress('producer-login-retired', async () => {
    await call(`BEGIN; ALTER ROLE ${producer} NOLOGIN; REVOKE belt_b2_producer FROM ${producer};
      ${requireRow(`EXISTS(SELECT FROM pg_roles WHERE rolname='${producer}' AND NOT rolcanlogin)
        AND NOT pg_has_role('${producer}','belt_b2_producer','MEMBER')`)} COMMIT;`);
  });
  return hash(fs.readFileSync(integration));
}

module.exports = { administrator, installRole, producer, precreateGroup, cases, seedSql, requireRow };
