-- PHASE 6 REVIEW DRAFT. Keep outside migration discovery until coordinated.
-- Depends on 0001–0100. Requires a verified project-bound service-role
-- PostgREST transport before deployment. No data changes or credentials.
BEGIN;

CREATE FUNCTION private.phase6_fixture_service_scope()
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $scope$
  SELECT COALESCE(current_setting('role', true)='service_role'
    AND claims->>'role'='service_role' AND claims->>'ref'='nofgpgexfqpcgauwnszc', false)
  FROM (SELECT NULLIF(current_setting('request.jwt.claims', true), '')::jsonb AS claims) j;
$scope$;
REVOKE ALL ON FUNCTION private.phase6_fixture_service_scope() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.phase6_fixture_pair(p_requester uuid,p_offerer uuid)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $pair$
  SELECT COALESCE(p_requester<>p_offerer AND p_requester IN
    ('8b4f8b16-cf3b-43e6-8f27-4ed64cbc7284','3c4e1dcd-9895-427f-9b85-e57096a31f86')
    AND p_offerer IN ('8b4f8b16-cf3b-43e6-8f27-4ed64cbc7284','3c4e1dcd-9895-427f-9b85-e57096a31f86'), false);
$pair$;
REVOKE ALL ON FUNCTION private.phase6_fixture_pair(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.phase6_fixture_place(p_id uuid,p_member uuid)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $place$
  SELECT l.provider_place_reference
  FROM private.movement_location_references l
  WHERE l.id=p_id AND l.owner_member_id=p_member AND l.source_kind='provider_resolved'
    AND l.resolution_status='resolved' AND l.provider_namespace='belt-development-synthetic-geography'
    AND l.resolution_version='fixture-v1'
    AND l.provider_place_reference IN ('west-gate','canal-stop','market-stop','east-depot','north-gate','north-depot');
$place$;
REVOKE ALL ON FUNCTION private.phase6_fixture_place(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Admission before any requester claim, provider quota or route publication.
-- The existing 0098 reader owns exact route-match, capacity, expiry and lock checks.
CREATE FUNCTION public.can_prepare_phase6_fixture_assessment_for_server(p_member uuid,p_need uuid,p_availability uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $prepare$
DECLARE selected jsonb; identity jsonb; o private.offering_route_evidence%ROWTYPE;
BEGIN
  IF NOT private.phase6_fixture_service_scope() THEN RETURN false; END IF;
  selected:=public.get_current_requester_availability_route_match_for_server(p_member,p_need,p_availability);
  IF selected->>'state' IS DISTINCT FROM 'reuse_existing' THEN RETURN false; END IF;
  identity:=selected->'identity';
  IF NOT private.phase6_fixture_pair(p_member,(identity->>'offeringMemberId')::uuid) THEN RETURN false; END IF;
  SELECT x.* INTO o FROM private.offering_route_evidence x WHERE x.id=(identity->>'routeEvidenceId')::uuid;
  IF NOT FOUND OR ROW(o.provider_namespace,o.provider_product,o.provider_version,o.evidence_schema_version,o.route_shape_format)
    IS DISTINCT FROM ROW('belt-development-synthetic-geography','belt-fixture-directions','fixture-v1','offering_route_evidence_v1','geojson_linestring_v1') THEN
    RETURN false;
  END IF;
  RETURN private.phase6_fixture_place(o.origin_location_reference_id,o.offering_member_id) IS NOT NULL
    AND private.phase6_fixture_place(o.destination_location_reference_id,o.offering_member_id) IS NOT NULL
    AND private.phase6_fixture_place((identity->>'requesterOriginLocationReferenceId')::uuid,p_member) IS NOT NULL
    AND private.phase6_fixture_place((identity->>'requesterDestinationLocationReferenceId')::uuid,p_member) IS NOT NULL;
END;
$prepare$;
REVOKE ALL ON FUNCTION public.can_prepare_phase6_fixture_assessment_for_server(uuid,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.can_prepare_phase6_fixture_assessment_for_server(uuid,uuid,uuid) TO service_role;

CREATE FUNCTION private.phase6_fixture_assessment_allowed(
  o private.offering_route_evidence, r private.requester_route_evidence
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $fixture$
DECLARE
  namespace constant text := 'belt-development-synthetic-geography';
  oo text; od text; ro text; rd text;
BEGIN
  -- PostgREST must authenticate the service JWT and set the database role.
  -- Caller-owned request data and app flags never enter this predicate.
  IF NOT private.phase6_fixture_service_scope()
    OR NOT private.phase6_fixture_pair(r.requesting_member_id,o.offering_member_id) THEN
    RETURN false;
  END IF;
  IF ROW(o.provider_namespace,o.provider_product,o.provider_version,o.evidence_schema_version,o.route_shape_format)
      IS DISTINCT FROM ROW(namespace,'belt-fixture-directions','fixture-v1','offering_route_evidence_v1','geojson_linestring_v1')
    OR ROW(r.provider_namespace,r.provider_product,r.provider_version,r.evidence_schema_version,r.route_shape_format)
      IS DISTINCT FROM ROW(namespace,'belt-fixture-directions','fixture-v1','requester_route_evidence_v1','geojson_linestring_v1') THEN
    RETURN false;
  END IF;
  oo:=private.phase6_fixture_place(o.origin_location_reference_id,o.offering_member_id);
  od:=private.phase6_fixture_place(o.destination_location_reference_id,o.offering_member_id);
  ro:=private.phase6_fixture_place(r.origin_location_reference_id,r.requesting_member_id);
  rd:=private.phase6_fixture_place(r.destination_location_reference_id,r.requesting_member_id);
  RETURN oo IS NOT NULL AND od IS NOT NULL AND ro IS NOT NULL AND rd IS NOT NULL
    AND o.provider_route_reference=format('fixture-v1:%s:%s',oo,od)
    AND r.provider_route_reference=format('fixture-v1:%s:%s',ro,rd);
END;
$fixture$;

REVOKE ALL ON FUNCTION private.phase6_fixture_assessment_allowed(
  private.offering_route_evidence,private.requester_route_evidence
) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.get_shared_segment_geographic_assessment_context_for_server(
  p_movement_need_id uuid,p_requesting_member_id uuid,p_offering_movement_intent_id uuid,p_offering_member_id uuid
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE
  n public.movement_needs%ROWTYPE; i private.offering_movement_intents%ROWTYPE;
  o private.offering_route_evidence%ROWTYPE; r private.requester_route_evidence%ROWTYPE;
  loc private.movement_location_references%ROWTYPE; refs jsonb:='[]';
  ctx jsonb; horizon timestamptz; stamp timestamptz; bindings record;
  unavailable jsonb:=jsonb_build_object('input_state','evidence_unavailable','reason',NULL,'context',NULL,
    'input_context_fingerprint',NULL,'expires_at',NULL,'offerer_shape',NULL,'requester_shape',NULL);
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='25000',MESSAGE='Geographic assessment requires READ COMMITTED';
  END IF;
  -- Parent locks serialize route producers; do not hold them during TS computation.
  -- Requester context first, then offerer parent/context, then route evidence.
  SELECT x.* INTO n FROM public.movement_needs x WHERE x.id=p_movement_need_id FOR UPDATE;
  IF NOT FOUND OR n.member_id IS DISTINCT FROM p_requesting_member_id OR p_requesting_member_id IS NULL
    OR p_offering_member_id IS NULL OR p_requesting_member_id=p_offering_member_id THEN RETURN unavailable; END IF;
  SELECT * INTO bindings FROM private.lock_requester_route_generation_context(n.id,n.member_id);
  SELECT x.* INTO i FROM private.offering_movement_intents x WHERE x.id=p_offering_movement_intent_id FOR UPDATE;
  IF NOT FOUND OR i.offering_member_id IS DISTINCT FROM p_offering_member_id THEN RETURN unavailable; END IF;
  PERFORM x.role FROM private.offering_movement_intent_locations x WHERE x.intent_id=i.id ORDER BY x.role FOR SHARE;
  PERFORM private.assert_offering_movement_intent(i.id);
  -- Pre-own parent and endpoint context before old evidence->intent assertion.
  FOR loc IN SELECT x.* FROM private.movement_location_references x WHERE x.id IN (
    SELECT location_reference_id FROM private.offering_movement_intent_locations WHERE intent_id=i.id
  ) ORDER BY x.id FOR SHARE LOOP
    IF loc.owner_member_id<>p_offering_member_id OR loc.resolution_status<>'resolved' OR loc.source_kind<>'provider_resolved'
      OR loc.latitude IS NULL OR loc.longitude IS NULL THEN RETURN jsonb_set(unavailable,'{input_state}','"evidence_invalid"'); END IF;
  END LOOP;
  SELECT x.* INTO o FROM private.offering_route_evidence x WHERE x.offering_movement_intent_id=i.id AND x.status='current' FOR UPDATE;
  IF NOT FOUND THEN RETURN unavailable; END IF;
  SELECT x.* INTO r FROM private.requester_route_evidence x WHERE x.movement_need_id=n.id AND x.status='current' FOR UPDATE;
  IF NOT FOUND THEN RETURN unavailable; END IF;
  stamp:=clock_timestamp();
  horizon:=LEAST(o.expires_at,r.expires_at,i.expires_at,COALESCE(n.latest_departure_at,n.earliest_departure_at),i.earliest_departure_at);
  -- Endpoint records are immutable; canonical fields still bind their exact contents.
  FOR loc IN SELECT x.* FROM private.movement_location_references x WHERE x.id IN (
    o.origin_location_reference_id,o.destination_location_reference_id,r.origin_location_reference_id,r.destination_location_reference_id
  ) ORDER BY x.id FOR SHARE LOOP
    horizon:=LEAST(horizon,loc.expires_at);
    refs:=refs||jsonb_build_array(jsonb_build_object('id',loc.id,'owner',loc.owner_member_id,
      'latitude',loc.latitude,'longitude',loc.longitude,'source',loc.source_kind,'status',loc.resolution_status,
      'provider',loc.provider_namespace,'reference',loc.provider_place_reference,'version',loc.resolution_version,
      'resolved_at',loc.resolved_at,'expires_at',loc.expires_at));
  END LOOP;
  -- Need/intent status gates current-use production. Roster/admission lifecycle is
  -- consumer-owned and cannot change the meaning of this geometric evidence.
  IF n.status<>'discoverable' OR i.status<>'current' OR horizon IS NULL OR NOT isfinite(horizon) OR horizon<=clock_timestamp() THEN
    RETURN jsonb_set(unavailable,'{input_state}','"evidence_stale"');
  END IF;
  -- The production tuple is unchanged. A separate, project-bound fixture
  -- predicate admits only the two reviewed synthetic participants.
  IF (ROW(o.provider_namespace,o.provider_product,o.provider_version,o.evidence_schema_version,o.route_shape_format)
    IS DISTINCT FROM ROW('mapbox-directions-v5','mapbox-directions','v5-driving-geojson-full-v1','offering_route_evidence_v1','geojson_linestring_v1')
    OR ROW(r.provider_namespace,r.provider_product,r.provider_version,r.evidence_schema_version,r.route_shape_format)
    IS DISTINCT FROM ROW('mapbox-directions-v5','mapbox-directions','v5-driving-geojson-full-v1','requester_route_evidence_v1','geojson_linestring_v1'))
    AND NOT private.phase6_fixture_assessment_allowed(o,r) THEN
    RETURN jsonb_set(jsonb_set(unavailable,'{input_state}','"evidence_invalid"'),'{reason}','"unsupported_provider_contract"');
  END IF;
  IF o.offering_member_id<>p_offering_member_id OR r.requesting_member_id<>p_requesting_member_id THEN
    RETURN jsonb_set(unavailable,'{input_state}','"evidence_invalid"'); END IF;
  PERFORM private.assert_offering_route_evidence(o.id);
  PERFORM private.assert_requester_route_evidence(r.id);
  ctx:=jsonb_build_object('need_id',n.id,'requester_id',n.member_id,'need_status',n.status,
    'requester_earliest',n.earliest_departure_at,'requester_latest',n.latest_departure_at,
    'intent_id',i.id,'offerer_id',i.offering_member_id,'intent_version',i.version,'intent_status',i.status,
    'offerer_earliest',i.earliest_departure_at,'offerer_latest',i.latest_departure_at,'intent_expiry',i.expires_at,
    'offerer_evidence',to_jsonb(o)-'route_shape'-'created_at',
    'requester_evidence',to_jsonb(r)-'route_shape'-'created_at','endpoint_references',refs,'expires_at',horizon,
    'algorithm_version','shared_segment_geographic_assessment_v1',
    'parameter_fingerprint',encode(sha256(convert_to(private.shared_segment_assessment_parameters(),'UTF8')),'hex'));
  IF horizon<=clock_timestamp() THEN RETURN jsonb_set(unavailable,'{input_state}','"evidence_stale"'); END IF;
  RETURN jsonb_build_object('input_state','ready','reason',NULL,'context',ctx,
    'input_context_fingerprint',encode(sha256(convert_to(ctx::text,'UTF8')),'hex'),
    'expires_at',horizon,'offerer_shape',o.route_shape,'requester_shape',r.route_shape);
EXCEPTION WHEN SQLSTATE '23514' OR no_data_found OR too_many_rows THEN
  IF COALESCE(n.latest_departure_at,n.earliest_departure_at)<=clock_timestamp()
    OR i.earliest_departure_at<=clock_timestamp() OR i.expires_at<=clock_timestamp()
    OR EXISTS(SELECT 1 FROM private.movement_location_references x WHERE x.id IN (
      SELECT location_reference_id FROM private.movement_need_locations WHERE movement_need_id=p_movement_need_id
      UNION ALL SELECT location_reference_id FROM private.offering_movement_intent_locations WHERE intent_id=p_offering_movement_intent_id
    ) AND x.expires_at<=clock_timestamp()) THEN
    RETURN jsonb_set(unavailable,'{input_state}','"evidence_stale"');
  END IF;
  RETURN jsonb_set(unavailable,'{input_state}','"evidence_invalid"');
END;
$$;

COMMIT;
