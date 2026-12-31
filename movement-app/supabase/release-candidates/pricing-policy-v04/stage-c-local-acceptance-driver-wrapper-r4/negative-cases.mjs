import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { seedSql } = require('../b2-qualification-cases.cjs');

export const negativeCases = Object.freeze(['invalid-provenance', 'unapproved-combination', 'unapproved-roles',
  'legacy-first', 'v04-first-and-proposal-protection', 'revoked-consent',
  'revoked-materialization', 'expired-consent', 'expired-materialization', 'publication-write-rollback','write-rollback']);
export const protectedTables = Object.freeze(['public.movement_needs','public.movement_offers','public.alignments',
  'public.movement_participants','private.offering_movement_availability','private.movement_offer_availability_bindings',
  'private.financial_proposals','private.financial_proposal_travellers','private.financial_agreements',
  'private.financial_components','private.wallet_accounts','private.wallet_transactions','private.wallet_postings',
  'private.movement_funding_holds','private.funded_activation_fee_finalizations','private.pricing_quotes',
  'private.pricing_geography_evidence','private.belt_b2_geography_attestations']);
export function protectedStateSql(ownedNeeds=[],pricingOnly=false) {
  for(const id of ownedNeeds)assert.match(id,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const ignored="ARRAY["+ownedNeeds.map(id=>"'"+id+"'").join(',')+"]::uuid[]";
  const tables=pricingOnly?protectedTables.filter(table=>['private.pricing_quotes','private.pricing_geography_evidence',
    'private.belt_b2_geography_attestations'].includes(table)):protectedTables;
  return 'SELECT jsonb_build_object(' + tables.map(table => {
    const where=!ownedNeeds.length?'':table==='private.belt_b2_geography_attestations'
      ?` WHERE NOT EXISTS(SELECT FROM private.pricing_geography_evidence g WHERE g.id=x.geography_id AND g.movement_need_id=ANY(${ignored}))`
      :['private.pricing_quotes','private.pricing_geography_evidence'].includes(table)?` WHERE NOT(x.movement_need_id=ANY(${ignored}))`:'';
    return `'${table}',(SELECT md5(coalesce(string_agg(to_jsonb(x)::text,'' ORDER BY to_jsonb(x)::text),'')) FROM ${table} x${where})`;
  }).join(',') + ');';
}
const arm = `EXECUTE current_setting('stage_c.arm') INTO q;`;
const issue = `SELECT x.* INTO STRICT s FROM public.record_movement_context_snapshot_for_server(f.movement_offer) x;
 SELECT x.* INTO STRICT p FROM public.issue_financial_proposal_for_server(q,1,s.snapshot_id,s.snapshot_version) x;`;
const consent = requester => `r:=pg_temp.snapshot_select_as('authenticated',f.${requester?'requester':'offerer'},format(
 'SELECT * FROM public.accept_my_financial_proposal_as_${requester?'requester(%L,%s)':'offerer(%L,%s,%L)'}',
 p.proposal_id,p.proposal_version${requester?'':',f.movement_offer'}));`;
const success = `IF r->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Stage C expected success'; END IF;`;
const denial = message => `IF r->>'state' IS DISTINCT FROM '23514' OR r->>'message' IS DISTINCT FROM '${message}'
 THEN RAISE EXCEPTION 'Stage C exact rejection mismatch'; END IF;`;
const head = `DO $case$ DECLARE f record; a record; q uuid; s record; p record; r jsonb; BEGIN
 SELECT * INTO STRICT f FROM pg_temp.snapshot_fixture;
 SELECT * INTO STRICT a FROM private.belt_b2_classifier_approvals WHERE match_id=f.match_evidence;
`;
const tail = 'END $case$;';
const publish = `SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $publish$ DECLARE q uuid; BEGIN ${arm} END $publish$;
RESET SESSION AUTHORIZATION;`;
const fetchQuote = `SELECT id INTO STRICT q FROM private.pricing_quotes WHERE movement_need_id=f.need AND status='current';`;
const revoke = `INSERT INTO private.belt_b2_dataset_safety_revocations(dataset_version,reason)
 VALUES('belt-b2-isolated-corridor-v1','Stage C synthetic rejection');`;

export function renderNegativeCase(target, kind) {
  assert.ok(negativeCases.includes(kind));
  let sql = seedSql(target, false);
  assert.ok(sql.endsWith('COMMIT;\n'));
  sql = sql.slice(0, -'COMMIT;\n'.length);
  if(kind==='unapproved-combination'){
    assert.equal(sql.split("'belt_exact_fixture_corridor'").length,2);
    sql=sql.replace("'belt_exact_fixture_corridor'","'stage_c_unapproved_classifier'");
  }
  // Shorten only the synthetic route-match producer input, never stored rows.
  if (kind.startsWith('expired-')) {
    assert.equal(sql.split("t + interval '2 hours'").length, 2);
    sql = sql.replace("t + interval '2 hours'", "t + interval '45 seconds'");
  }
  sql += `
UPDATE private.transport_geography_datasets SET status='approved' WHERE transport_geography_version='belt-b2-isolated-corridor-v1';
SELECT set_config('stage_c.arm',format('SELECT quote_id FROM public.publish_belt_b2_quote_for_server(%L,%L,%L,%L,%s,%L,%s,1583,''[]'')',
 a.id,a.classifier_build_sha256,a.dataset_sha256,a.match_id,a.match_version,a.route_id,a.route_version),true) AS arm
FROM private.belt_b2_classifier_approvals a JOIN pg_temp.snapshot_fixture f ON f.match_evidence=a.match_id \\gset
SELECT set_config('stage_c.match',a.match_id::text,true),set_config('stage_c.route',a.route_id::text,true)
 FROM private.belt_b2_classifier_approvals a JOIN pg_temp.snapshot_fixture f ON f.match_evidence=a.match_id \\gset
SELECT set_config('stage_c.offer',f.movement_offer::text,true),set_config('stage_c.actor',f.offerer::text,true),
 set_config('stage_c.approval',a.id::text,true)
 FROM private.belt_b2_classifier_approvals a JOIN pg_temp.snapshot_fixture f ON f.match_evidence=a.match_id \\gset
`;
  if(kind==='unapproved-combination'){
    sql+=`SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $scope$ BEGIN BEGIN
 PERFORM public.get_belt_b2_invitation_scope_for_server(current_setting('stage_c.offer')::uuid,
 current_setting('stage_c.actor')::uuid,current_setting('stage_c.approval')::uuid);
 RAISE EXCEPTION 'Stage C unapproved classifier accepted';
 EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM<>'Approved synthetic classifier scope required' THEN RAISE; END IF; END;
END $scope$;
RESET SESSION AUTHORIZATION;`;
  }else if (kind === 'invalid-provenance') {
    sql += `SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $invalid$ DECLARE q uuid; bad text; BEGIN
 FOREACH bad IN ARRAY ARRAY[replace(current_setting('stage_c.arm'), current_setting('belt_b2_test.build_sha256'),repeat('f',64)),
 replace(current_setting('stage_c.arm'), current_setting('belt_b2_test.dataset_sha256'),repeat('e',64)),
 replace(current_setting('stage_c.arm'),current_setting('stage_c.match'),'00000000-0000-4000-8000-000000000001'),
 replace(current_setting('stage_c.arm'),current_setting('stage_c.route'),'00000000-0000-4000-8000-000000000002'),
 replace(current_setting('stage_c.arm'),',1583,',',1584,')] LOOP
 BEGIN EXECUTE bad INTO q; RAISE EXCEPTION 'Stage C invalid provenance accepted';
 EXCEPTION WHEN check_violation THEN
 IF SQLERRM<>'BELT classifier, dataset, source or result differs from approval' THEN RAISE; END IF;
 END; END LOOP;
END $invalid$;
RESET SESSION AUTHORIZATION;`;
  } else if (kind === 'unapproved-roles') {
    sql += `${head}
FOR r IN SELECT pg_temp.snapshot_select_as(role_name,NULL,current_setting('stage_c.arm'))
 FROM unnest(ARRAY['anon','authenticated','service_role']) role_name LOOP
 IF r->>'state' IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'Stage C unauthorized publication accepted'; END IF;
END LOOP;
FOR r IN SELECT pg_temp.snapshot_select_as(role_name,NULL,format(
 'SELECT * FROM public.read_belt_b2_quote_for_server(%L,%L,%L)',f.movement_offer,f.offerer,a.id))
 FROM unnest(ARRAY['anon','authenticated','service_role']) role_name LOOP
 IF r->>'state' IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'Stage C unauthorized readback accepted'; END IF;
END LOOP;
IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='belt_b2_producer' AND NOT rolcanlogin AND NOT rolinherit
 AND NOT(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
 OR has_schema_privilege('belt_b2_fixture_test','private','USAGE')
 OR has_schema_privilege('belt_b2_fixture_test','public','CREATE')
 OR has_table_privilege('belt_b2_fixture_test','private.pricing_quotes','INSERT')
 OR has_function_privilege('belt_b2_fixture_test','public.record_pricing_quote_for_server(uuid,integer,text,numeric)','EXECUTE')
 OR pg_has_role('belt_b2_fixture_test','belt_b2_producer','SET')
 THEN RAISE EXCEPTION 'Stage C least privilege differs'; END IF;
${tail}`;
  } else if (kind === 'legacy-first') {
    sql += `${head} q:=pg_temp.record_result(f.match_evidence);
 PERFORM public.record_pricing_quote_for_server(q,1,'trusted_server_result_infrastructure_v1',100000); ${tail}
SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $legacy$ DECLARE q uuid; BEGIN BEGIN ${arm}
 RAISE EXCEPTION 'Stage C cross-policy replacement accepted';
EXCEPTION WHEN check_violation THEN IF SQLERRM<>'Conflicting current pricing policy' THEN RAISE; END IF; END; END $legacy$;
RESET SESSION AUTHORIZATION;
${head} IF NOT EXISTS(SELECT FROM private.pricing_quotes WHERE movement_need_id=f.need
 AND status='current' AND seat_price_minor=100000 AND pricing_policy_version='trusted_server_result_infrastructure_v1')
 THEN RAISE EXCEPTION 'Stage C legacy amount changed'; END IF; ${tail}`;
  } else if(kind==='publication-write-rollback'){
    sql+=`${head}q:=pg_temp.record_result(f.match_evidence);${tail}
CREATE FUNCTION private.stage_c_abort_publish() RETURNS trigger LANGUAGE plpgsql AS $f$
 BEGIN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Stage C synthetic publisher abort'; END $f$;
CREATE TRIGGER stage_c_abort_publish BEFORE INSERT ON private.pricing_quotes FOR EACH ROW EXECUTE FUNCTION private.stage_c_abort_publish();
SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $abort$ DECLARE q uuid; BEGIN BEGIN ${arm} RAISE EXCEPTION 'Stage C write failure absent';
EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'Stage C synthetic publisher abort' THEN RAISE; END IF; END; END $abort$;
RESET SESSION AUTHORIZATION;
${head}IF EXISTS(SELECT FROM private.pricing_quotes WHERE movement_need_id=f.need)
 OR (SELECT count(*) FROM private.pricing_geography_evidence WHERE movement_need_id=f.need AND status='current')<>1
 OR EXISTS(SELECT FROM private.pricing_geography_evidence WHERE movement_need_id=f.need AND classifier_name<>'test-classifier')
 THEN RAISE EXCEPTION 'Stage C publisher rollback changed original geography'; END IF;${tail}`;
  } else {
    sql += publish;
    if (kind === 'v04-first-and-proposal-protection') {
      sql += `${head}${fetchQuote}
 BEGIN PERFORM public.record_pricing_quote_for_server((SELECT pricing_geography_evidence_id FROM private.pricing_quotes WHERE id=q),
 1,'trusted_server_result_infrastructure_v1',100000); RAISE EXCEPTION 'Stage C cross-policy replacement accepted';
 EXCEPTION WHEN check_violation THEN IF SQLERRM<>'Conflicting current pricing policy' THEN RAISE; END IF; END;
 ${issue}
 BEGIN PERFORM pg_temp.record_result(f.match_evidence,'{"classifier_version":"stage-c-incompatible"}');
 RAISE EXCEPTION 'Stage C pending proposal replaced'; EXCEPTION WHEN check_violation THEN
 IF SQLERRM<>'Existing live pricing commitment protects geography evidence' THEN RAISE; END IF; END;
 ${consent(false)}${success}
 BEGIN PERFORM pg_temp.record_result(f.match_evidence,'{"classifier_version":"stage-c-after-consent"}');
 RAISE EXCEPTION 'Stage C consented proposal replaced'; EXCEPTION WHEN check_violation THEN
 IF SQLERRM<>'Existing live pricing commitment protects geography evidence' THEN RAISE; END IF; END;
 ${tail}`;
    } else {
      if (kind === 'write-rollback') sql += `CREATE FUNCTION private.stage_c_abort() RETURNS trigger LANGUAGE plpgsql AS $f$
 BEGIN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Stage C synthetic materialization abort'; END $f$;
CREATE TRIGGER stage_c_abort BEFORE INSERT ON private.financial_agreements FOR EACH ROW EXECUTE FUNCTION private.stage_c_abort();`;
      sql += head + fetchQuote + issue;
      if (kind.endsWith('materialization') || kind === 'write-rollback') sql += consent(false) + success;
      if (kind.startsWith('revoked-')) sql += revoke;
      if (kind.startsWith('expired-')) sql += `PERFORM pg_sleep(greatest(0,extract(epoch FROM
 (SELECT expires_at FROM private.financial_proposals WHERE id=p.proposal_id)-clock_timestamp()))+0.1);`;
      sql += consent(kind.endsWith('materialization') || kind === 'write-rollback');
      if (kind === 'write-rollback') sql += `IF r->>'state' IS DISTINCT FROM 'P0001' OR r->>'message' IS DISTINCT FROM 'Stage C synthetic materialization abort'
 THEN RAISE EXCEPTION 'Stage C rollback fault did not occur'; END IF;
 IF EXISTS(SELECT FROM private.financial_proposals WHERE id=p.proposal_id AND financial_agreement_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Stage C partial materialization persisted'; END IF;`;
      else sql += denial(kind.startsWith('revoked-') ? 'BELT pricing dataset is not eligible' :
        kind.endsWith('materialization') ? 'Exact current offerer-consented proposal required' : 'Exact current unmaterialized proposal required');
      sql += tail;
    }
  }
  return sql + `\nROLLBACK;\n\\echo BELT_STAGE_C_NEGATIVE_PASS=${kind}\n`;
}
