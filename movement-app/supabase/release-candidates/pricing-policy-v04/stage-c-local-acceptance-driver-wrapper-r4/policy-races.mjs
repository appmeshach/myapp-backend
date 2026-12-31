import { validateFixture } from './lifecycle-sql.mjs';
export const policyRaceCases=Object.freeze(['concurrent-legacy-first','concurrent-v04-first']);
export function producerArm(f){
 validateFixture(f);
 if(!/^[a-f0-9]{64}$/.test(f.build)||!/^[a-f0-9]{64}$/.test(f.dataset))throw new Error('Unbound classifier digest');
 return `SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
 SELECT * FROM public.publish_belt_b2_quote_for_server('${f.approval}','${f.build}','${f.dataset}',
 '${f.match}',${f.matchVersion},'${f.route}',${f.routeVersion},1583,'[]');
 RESET SESSION AUTHORIZATION;`;
}
export function legacyArm(f,existing){
 validateFixture(f);
 return `DO $legacy$ DECLARE g record; BEGIN
 PERFORM 1 FROM public.movement_needs WHERE id='${f.need}' FOR UPDATE;
 ${existing?`SELECT id AS pricing_geography_evidence_id,version AS pricing_geography_evidence_version
 INTO STRICT g FROM private.pricing_geography_evidence WHERE movement_need_id='${f.need}' AND status='current';`:
 `SELECT * INTO STRICT g FROM public.record_pricing_geography_evidence_for_server('${f.match}',${f.matchVersion},
 '${f.route}',${f.routeVersion},1583,'[]','test-classifier','v1','test-v1');`}
 SET LOCAL ROLE service_role;
 PERFORM public.record_pricing_quote_for_server(g.pricing_geography_evidence_id,g.pricing_geography_evidence_version,
 'trusted_server_result_infrastructure_v1',100000);RESET ROLE;
 END $legacy$;`;
}
export function expectPolicyConflict(statement){
 // A whole statement can include role switches. Execute each in a nested
 // subtransaction; the expected failure rolls back all attempted changes.
 return `DO $conflict$ BEGIN BEGIN ${statement}
 RAISE EXCEPTION 'Stage C expected cross-policy conflict absent';
 EXCEPTION WHEN check_violation THEN IF SQLERRM<>'Conflicting current pricing policy' THEN RAISE; END IF;
 END;END $conflict$;`;
}
