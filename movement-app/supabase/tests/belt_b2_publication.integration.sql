-- Append to the pinned 0074 fixture prefix with render-b2-integration.cjs.
-- The matching target check is prepended by the renderer before fixture setup.
\set ON_ERROR_STOP on
SELECT set_config('belt_b2_test.build_sha256', :'build_sha256', true),
       set_config('belt_b2_test.dataset_sha256', :'dataset_sha256', true),
       set_config('belt_b2_test.dataset_bytes', :'dataset_bytes', true),
       set_config('belt_b2_test.mode', :'mode', true);

CREATE ROLE belt_b2_fixture_test NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT belt_b2_producer TO belt_b2_fixture_test;
CREATE ROLE belt_b2_fixture_other NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT belt_b2_producer TO belt_b2_fixture_other;

INSERT INTO private.transport_geography_datasets (
  transport_geography_version, dataset_family, dataset_release, schema_version, theme, feature_type,
  extract_format, source_license, source_attribution, source_locator, coverage_crs, coverage_bbox,
  content_sha256, byte_length, feature_count, status
) VALUES (
  'belt-b2-isolated-corridor-v1', 'belt_synthetic_b2', 'b2-isolated-fixture', '1', 'transportation', 'segment',
  'belt_fixture_json_v1', 'synthetic-test', 'BELT synthetic fixture', 'local:fixture', 'EPSG:4326',
  '{"xmin":3.4,"ymin":6.4,"xmax":3.6,"ymax":6.5}',
  current_setting('belt_b2_test.dataset_sha256'), current_setting('belt_b2_test.dataset_bytes')::bigint, 1, 'approved'
);

INSERT INTO private.belt_b2_classifier_approvals (
  producer_login, classifier_name, classifier_version, classifier_build_sha256, dataset_version, dataset_sha256,
  scope, match_id, match_version, route_id, route_version, corridor_distance_meters, geographic_events
)
SELECT 'belt_b2_fixture_test', 'belt_exact_fixture_corridor', '1', current_setting('belt_b2_test.build_sha256'),
  'belt-b2-isolated-corridor-v1', current_setting('belt_b2_test.dataset_sha256'), 'isolated_fixture',
  m.id,m.version,m.route_evidence_id,m.route_evidence_version,1583,'[]'
FROM pg_temp.snapshot_fixture f JOIN private.trusted_route_match_evidence m ON m.id=f.match_evidence;

SELECT set_config('belt_b2_test.approval', id::text, true) FROM private.belt_b2_classifier_approvals;
SELECT set_config('belt_b2_test.arm', format(
  'SELECT quote_id FROM public.publish_belt_b2_quote_for_server(%L,%L,%L,%L,%s,%L,%s,1583::bigint,''[]''::jsonb)',
  id,classifier_build_sha256,dataset_sha256,match_id,match_version,route_id,route_version),true)
FROM private.belt_b2_classifier_approvals;

DO $$
DECLARE r jsonb; held_geo uuid;
BEGIN
  IF current_setting('belt_b2_test.mode') NOT IN ('legacy-first','consent','materialized') THEN
    RAISE EXCEPTION 'Unknown B2 regression mode';
  END IF;
  FOR r IN SELECT pg_temp.snapshot_select_as(role_name,NULL,format(
    'SELECT public.get_belt_b2_classification_context(%L::uuid)',current_setting('belt_b2_test.approval')))
    FROM unnest(ARRAY['anon','authenticated','service_role']) role_name LOOP
    IF r->>'state' IS DISTINCT FROM '42501' THEN RAISE EXCEPTION 'Unapproved role accepted'; END IF;
  END LOOP;
  IF current_setting('belt_b2_test.mode')='legacy-first' THEN
    SELECT pg_temp.record_result(f.match_evidence) INTO STRICT held_geo FROM pg_temp.snapshot_fixture f;
    PERFORM public.record_pricing_quote_for_server(held_geo,1,'trusted_server_result_infrastructure_v1',12345);
  END IF;
END $$;

SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_other;
DO $$
BEGIN
  BEGIN
    PERFORM public.get_belt_b2_classification_context(current_setting('belt_b2_test.approval')::uuid);
    RAISE EXCEPTION 'Wrong producer accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET SESSION AUTHORIZATION;

SET LOCAL SESSION AUTHORIZATION belt_b2_fixture_test;
DO $$
DECLARE context jsonb; q uuid; replay uuid;
BEGIN
  context:=public.get_belt_b2_classification_context(current_setting('belt_b2_test.approval')::uuid);
  IF context->'classification'->>'route_order' IS DISTINCT FROM 'forward' THEN
    RAISE EXCEPTION 'Exact trusted classifier input failed';
  END IF;
  BEGIN
    EXECUTE replace(current_setting('belt_b2_test.arm'),current_setting('belt_b2_test.dataset_sha256'),repeat('f',64));
    RAISE EXCEPTION 'Wrong digest accepted';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM <> 'BELT classifier, dataset, source or result differs from approval' THEN RAISE; END IF;
  END;
  IF current_setting('belt_b2_test.mode')='legacy-first' THEN
    BEGIN
      EXECUTE current_setting('belt_b2_test.arm');
      RAISE EXCEPTION 'v0.4 superseded a current legacy quote';
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM <> 'Conflicting current pricing policy' THEN RAISE; END IF;
    END;
  ELSE
    EXECUTE current_setting('belt_b2_test.arm') INTO STRICT q;
    EXECUTE current_setting('belt_b2_test.arm') INTO STRICT replay;
    IF q IS DISTINCT FROM replay THEN RAISE EXCEPTION 'Exact replay changed quote identity'; END IF;
    PERFORM set_config('belt_b2_test.quote',q::text,true);
  END IF;
END $$;
RESET SESSION AUTHORIZATION;

CREATE FUNCTION pg_temp.b2_financial_graph(agreement_id uuid, requester uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'agreement',(SELECT to_jsonb(a) FROM private.financial_agreements a WHERE a.id=$1),
    'components',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM private.financial_components c WHERE c.agreement_id=$1),
    'hold',(SELECT to_jsonb(h) FROM private.movement_funding_holds h WHERE h.financial_agreement_id=$1),
    'postings',(SELECT jsonb_agg(to_jsonb(wp) ORDER BY to_jsonb(wp)::text) FROM private.wallet_postings wp
      JOIN private.wallet_accounts wa ON wa.id=wp.account_id WHERE wa.member_id=$2)
  )
$$;

DO $$
DECLARE q private.pricing_quotes%ROWTYPE; p private.financial_proposals%ROWTYPE;
  f record; snapshot record; issued record; result jsonb; g private.financial_agreements%ROWTYPE;
  original_proposal jsonb; financial_before jsonb; financial_after jsonb; required bigint;
BEGIN
  IF current_setting('belt_b2_test.mode')='legacy-first' THEN
    SELECT x.* INTO STRICT q FROM private.pricing_quotes x JOIN pg_temp.snapshot_fixture f ON x.movement_need_id=f.need;
    IF q.status <> 'current' OR q.seat_price_minor <> 12345 OR EXISTS (SELECT 1 FROM private.belt_b2_geography_attestations) THEN
      RAISE EXCEPTION 'Rejected cross-policy publication left changes';
    END IF;
    SELECT * INTO STRICT f FROM pg_temp.snapshot_fixture;
    SELECT * INTO STRICT snapshot FROM public.record_movement_context_snapshot_for_server(f.movement_offer);
    PERFORM public.issue_financial_proposal_for_server(q.id,q.version,snapshot.snapshot_id,snapshot.snapshot_version);
    BEGIN
      PERFORM pg_temp.record_result(f.match_evidence,'{"classifier_version":"legacy_pending_replacement"}');
      RAISE EXCEPTION 'Incompatible legacy geography replaced a pending legacy proposal';
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM <> 'Existing live pricing commitment protects geography evidence' THEN RAISE; END IF;
    END;
    RETURN;
  END IF;
  SELECT x.* INTO STRICT q FROM private.pricing_quotes x WHERE x.id=current_setting('belt_b2_test.quote')::uuid;
  IF q.seat_price_minor<>50000 OR q.pricing_policy_version<>'belt_pricing_v0_4' OR q.version<>1 THEN
    RAISE EXCEPTION 'Unexpected v0.4 price, policy or version';
  END IF;
  BEGIN
    PERFORM public.record_pricing_quote_for_server(q.pricing_geography_evidence_id,q.pricing_geography_evidence_version,
      'trusted_server_result_infrastructure_v1',12345);
    RAISE EXCEPTION 'Legacy superseded a current v0.4 quote';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM <> 'Conflicting current pricing policy' THEN RAISE; END IF;
  END;

  SELECT * INTO STRICT f FROM pg_temp.snapshot_fixture;
  SELECT * INTO STRICT snapshot FROM public.record_movement_context_snapshot_for_server(f.movement_offer);
  SELECT * INTO STRICT issued FROM public.issue_financial_proposal_for_server(q.id,q.version,snapshot.snapshot_id,snapshot.snapshot_version);
  SELECT x.* INTO STRICT p FROM private.financial_proposals x WHERE x.id=issued.proposal_id;
  BEGIN
    PERFORM pg_temp.record_result(f.match_evidence,'{"classifier_version":"same_policy_replacement"}');
    RAISE EXCEPTION 'Incompatible geography replaced a current pending proposal';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM <> 'Existing live pricing commitment protects geography evidence' THEN RAISE; END IF;
  END;
  UPDATE private.transport_geography_datasets SET status='superseded'
    WHERE transport_geography_version='belt-b2-isolated-corridor-v1';
  -- A safety revocation can follow routine supersession and must block consent.
  BEGIN
    INSERT INTO private.belt_b2_dataset_safety_revocations(dataset_version,reason)
      VALUES('belt-b2-isolated-corridor-v1','Synthetic consent test');
    result:=pg_temp.snapshot_select_as('authenticated',f.offerer,format(
      'SELECT * FROM public.accept_my_financial_proposal_as_offerer(%L,%s,%L)',p.id,p.version,f.movement_offer));
    IF result->>'state' IS DISTINCT FROM '23514' OR result->>'message' IS DISTINCT FROM 'BELT pricing dataset is not eligible' THEN
      RAISE EXCEPTION 'New offerer consent did not reject revoked evidence';
    END IF;
    RAISE EXCEPTION USING ERRCODE='P0002', MESSAGE='Rollback synthetic revocation';
  EXCEPTION WHEN no_data_found THEN
    IF SQLERRM <> 'Rollback synthetic revocation' THEN RAISE; END IF;
  END;
  result:=pg_temp.snapshot_select_as('authenticated',f.offerer,format(
    'SELECT * FROM public.accept_my_financial_proposal_as_offerer(%L,%s,%L)',p.id,p.version,f.movement_offer));
  IF NOT (result->>'ok')::boolean THEN RAISE EXCEPTION 'Eligible consent failed after routine supersession: %',result->>'state'; END IF;
  BEGIN
    PERFORM pg_temp.record_result(f.match_evidence,'{"classifier_version":"after_consent"}');
    RAISE EXCEPTION 'Incompatible geography replaced a consented proposal';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM <> 'Existing live pricing commitment protects geography evidence' THEN RAISE; END IF;
  END;
  IF current_setting('belt_b2_test.mode')='materialized' THEN
    result:=pg_temp.snapshot_select_as('authenticated',f.requester,format(
      'SELECT * FROM public.accept_my_financial_proposal_as_requester(%L,%s)',p.id,p.version));
    IF NOT (result->>'ok')::boolean THEN RAISE EXCEPTION 'First materialization failed: %',result->>'state'; END IF;
    SELECT a.* INTO STRICT g FROM private.financial_agreements a JOIN private.financial_proposals fp
      ON fp.financial_agreement_id=a.id WHERE fp.id=p.id;
    SELECT sum(amount_minor::numeric)::bigint INTO STRICT required FROM private.financial_components
      WHERE agreement_id=g.id AND component_key IN ('requester_platform_share','movement_contribution');
    PERFORM public.ensure_ngn_wallet_accounts_for_server(f.requester);
    PERFORM public.record_wallet_top_up_for_server(f.requester,required+100,'NGN','test-b2','fund-'||gen_random_uuid());
    result:=pg_temp.snapshot_select_as('authenticated',f.requester,format(
      'SELECT * FROM public.hold_my_movement_funds(%L,%s)',g.id,g.version));
    IF NOT (result->>'ok')::boolean THEN RAISE EXCEPTION 'Synthetic funding failed: %',result->>'state'; END IF;
    IF NOT EXISTS (SELECT 1 FROM private.movement_funding_holds h WHERE h.agreement_id=g.id) THEN
      RAISE EXCEPTION 'Expected durable-in-transaction funding hold';
    END IF;
  END IF;
  SELECT pg_temp.b2_financial_graph(g.id,f.requester) INTO financial_before;
  SELECT to_jsonb(x) INTO STRICT original_proposal FROM private.financial_proposals x WHERE x.id=p.id;
  INSERT INTO private.belt_b2_dataset_safety_revocations(dataset_version,reason)
    VALUES('belt-b2-isolated-corridor-v1','Synthetic safety finding');
  result:=pg_temp.snapshot_select_as('authenticated',f.requester,format(
    'SELECT * FROM public.accept_my_financial_proposal_as_requester(%L,%s)',p.id,p.version));
  IF current_setting('belt_b2_test.mode')='materialized' THEN
    IF NOT (result->>'ok')::boolean THEN
      RAISE EXCEPTION 'Historical agreement replay or amounts changed';
    END IF;
  ELSIF result->>'state' IS DISTINCT FROM '23514' OR result->>'message' IS DISTINCT FROM 'BELT pricing dataset is not eligible' THEN
    RAISE EXCEPTION 'First materialization accepted revoked evidence or returned the wrong guard';
  END IF;
  IF (SELECT to_jsonb(x) FROM private.financial_proposals x WHERE x.id=p.id) IS DISTINCT FROM original_proposal THEN
    RAISE EXCEPTION 'Recorded proposal or consent changed';
  END IF;
  SELECT pg_temp.b2_financial_graph(g.id,f.requester) INTO financial_after;
  IF financial_before IS DISTINCT FROM financial_after THEN RAISE EXCEPTION 'Financial records changed'; END IF;
END $$;
ROLLBACK;
\echo BELT_B2_SQL_ROLLBACK_PASS
