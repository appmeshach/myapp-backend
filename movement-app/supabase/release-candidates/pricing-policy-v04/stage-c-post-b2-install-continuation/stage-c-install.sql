BEGIN;

-- Unnumbered Stage C Development candidate. Do not copy into migrations until
-- the authoritative Development ledger and the 0111 disposition are reviewed.
DO $$
BEGIN
  IF current_user <> 'postgres' OR session_user <> 'postgres'
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='postgres' AND rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C requires the reviewed migration executor';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer'
      AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit)) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C requires the existing NOLOGIN, NOINHERIT producer group';
  END IF;
END;
$$;

-- Privileged role administration is separately performed by supabase_admin.
-- The non-superuser migration validates that contract without role mutations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='belt_b2_fixture_test'
      AND rolcanlogin AND rolinherit AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND rolconnlimit=2)
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles member_role ON member_role.oid=m.member
      JOIN pg_catalog.pg_roles group_role ON group_role.oid=m.roleid
      WHERE member_role.rolname='belt_b2_fixture_test' AND group_role.rolname='belt_b2_producer'
        AND m.inherit_option AND NOT m.set_option AND NOT m.admin_option)
    OR (SELECT count(*) FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles member_role ON member_role.oid=m.member
      WHERE member_role.rolname='belt_b2_fixture_test')<>1 THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Stage C producer LOGIN or group membership differs';
  END IF;
END;
$$;

CREATE FUNCTION public.get_belt_b2_invitation_scope_for_server(
  p_invitation_id uuid, p_actor_id uuid, p_approval_id uuid
)
RETURNS TABLE (
  invitation_id uuid, movement_need_id uuid, availability_id uuid,
  requester_id uuid, offerer_id uuid, approval_id uuid,
  match_id uuid, match_version integer, route_id uuid, route_version integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE approval private.belt_b2_classifier_approvals%ROWTYPE;
BEGIN
  IF session_user::name <> 'belt_b2_fixture_test' THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Exact approved BELT producer required';
  END IF;
  SELECT x.* INTO approval FROM private.belt_b2_classifier_approvals x WHERE x.id=p_approval_id;
  IF NOT FOUND OR approval.producer_login IS DISTINCT FROM session_user::name
    OR approval.scope IS DISTINCT FROM 'isolated_fixture'
    OR approval.classifier_name IS DISTINCT FROM 'belt_exact_fixture_corridor'
    OR approval.classifier_version IS DISTINCT FROM '1'
    OR approval.dataset_version IS DISTINCT FROM 'belt-b2-isolated-corridor-v1' THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Approved synthetic classifier scope required';
  END IF;
  -- The publisher owns the new-versus-replay eligibility decision. This
  -- context lookup must keep exact existing quotes readable after routine
  -- dataset supersession while still rejecting safety revocation.
  PERFORM private.belt_b2_check_dataset(approval,false);
  RETURN QUERY
  SELECT o.id, o.movement_need_id, ab.availability_id, m.requesting_member_id,
    o.offering_member_id, approval.id, rb.route_match_evidence_id, m.version,
    m.route_evidence_id, m.route_evidence_version
  FROM public.movement_offers o
  JOIN public.movement_needs n ON n.id=o.movement_need_id
  JOIN private.movement_offer_route_match_bindings rb ON rb.movement_offer_id=o.id
  JOIN private.movement_offer_availability_bindings ab ON ab.movement_offer_id=o.id
  JOIN private.trusted_route_match_evidence m ON m.id=rb.route_match_evidence_id
    AND m.version=rb.route_match_evidence_version
  WHERE o.id=p_invitation_id AND o.status='pending' AND n.status='discoverable'
    AND rb.movement_need_id=o.movement_need_id AND ab.movement_need_id=o.movement_need_id
    AND rb.offering_member_id=o.offering_member_id AND ab.offering_member_id=o.offering_member_id
    AND rb.offering_movement_intent_id=ab.offering_movement_intent_id
    AND rb.route_match_evidence_id=approval.match_id AND rb.route_match_evidence_version=approval.match_version
    AND m.route_evidence_id=approval.route_id AND m.route_evidence_version=approval.route_version
    AND m.requesting_member_id=n.member_id
    AND p_actor_id IN (m.requesting_member_id,o.offering_member_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Invitation does not match approved producer scope';
  END IF;
END;
$$;

CREATE FUNCTION public.read_belt_b2_quote_for_server(
  p_invitation_id uuid, p_actor_id uuid, p_approval_id uuid
)
RETURNS TABLE (
  invitation_id uuid, approval_id uuid, quote_id uuid, quote_version integer,
  quote_policy_version text, amount_minor bigint, currency text,
  quote_created_at timestamptz, quote_expires_at timestamptz,
  classifier_name text, classifier_version text, classifier_build_sha256 text,
  dataset_version text, dataset_sha256 text, scope text,
  match_id uuid, match_version integer, route_id uuid, route_version integer,
  geography_id uuid, geography_version integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE approval private.belt_b2_classifier_approvals%ROWTYPE;
  quote private.pricing_quotes%ROWTYPE; evidence private.pricing_geography_evidence%ROWTYPE;
  attestation private.belt_b2_geography_attestations%ROWTYPE; quote_count bigint;
BEGIN
  IF session_user::name <> 'belt_b2_fixture_test' THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Exact approved BELT producer required';
  END IF;
  SELECT x.* INTO approval FROM private.belt_b2_classifier_approvals x WHERE x.id=p_approval_id;
  IF NOT FOUND OR approval.producer_login IS DISTINCT FROM session_user::name THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Exact approved BELT producer required';
  END IF;
  PERFORM 1 FROM public.get_belt_b2_invitation_scope_for_server(p_invitation_id,p_actor_id,p_approval_id);
  SELECT count(*) INTO quote_count
  FROM private.pricing_quotes q
  JOIN private.pricing_geography_evidence g ON g.id=q.pricing_geography_evidence_id
    AND g.version=q.pricing_geography_evidence_version
  JOIN private.belt_b2_geography_attestations t ON t.geography_id=g.id AND t.geography_version=g.version
  WHERE q.movement_need_id=(SELECT o.movement_need_id FROM public.movement_offers o WHERE o.id=p_invitation_id)
    AND q.offering_member_id=(SELECT o.offering_member_id FROM public.movement_offers o WHERE o.id=p_invitation_id)
    AND q.pricing_policy_version='belt_pricing_v0_4' AND q.currency='NGN' AND q.status='current'
    AND q.expires_at>clock_timestamp() AND t.approval_id=p_approval_id
    AND g.route_match_evidence_id=approval.match_id AND g.route_match_evidence_version=approval.match_version
    AND g.route_evidence_id=approval.route_id AND g.route_evidence_version=approval.route_version
    AND g.classifier_name=approval.classifier_name AND g.classifier_version=approval.classifier_version
    AND g.transport_geography_version=approval.dataset_version;
  IF quote_count=0 THEN RETURN; ELSIF quote_count<>1 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Ambiguous approved quote readback';
  END IF;
  SELECT q.* INTO STRICT quote
  FROM private.pricing_quotes q
  JOIN private.pricing_geography_evidence g ON g.id=q.pricing_geography_evidence_id
    AND g.version=q.pricing_geography_evidence_version
  JOIN private.belt_b2_geography_attestations t ON t.geography_id=g.id AND t.geography_version=g.version
  WHERE q.movement_need_id=(SELECT o.movement_need_id FROM public.movement_offers o WHERE o.id=p_invitation_id)
    AND q.offering_member_id=(SELECT o.offering_member_id FROM public.movement_offers o WHERE o.id=p_invitation_id)
    AND q.pricing_policy_version='belt_pricing_v0_4' AND q.currency='NGN' AND q.status='current'
    AND q.expires_at>clock_timestamp() AND t.approval_id=p_approval_id
    AND g.route_match_evidence_id=approval.match_id AND g.route_match_evidence_version=approval.match_version
    AND g.route_evidence_id=approval.route_id AND g.route_evidence_version=approval.route_version
    AND g.classifier_name=approval.classifier_name AND g.classifier_version=approval.classifier_version
    AND g.transport_geography_version=approval.dataset_version;
  PERFORM private.assert_pricing_quote(quote.id);
  SELECT x.* INTO STRICT evidence FROM private.pricing_geography_evidence x
    WHERE x.id=quote.pricing_geography_evidence_id AND x.version=quote.pricing_geography_evidence_version;
  SELECT x.* INTO STRICT attestation FROM private.belt_b2_geography_attestations x WHERE x.geography_id=evidence.id;
  IF attestation.approval_id IS DISTINCT FROM p_approval_id
    OR ROW(evidence.route_match_evidence_id,evidence.route_match_evidence_version,
      evidence.route_evidence_id,evidence.route_evidence_version,evidence.classifier_name,
      evidence.classifier_version,evidence.transport_geography_version,evidence.geographic_events)
      IS DISTINCT FROM ROW(approval.match_id,approval.match_version,approval.route_id,approval.route_version,
        approval.classifier_name,approval.classifier_version,approval.dataset_version,approval.geographic_events)
    OR approval.dataset_sha256 IS DISTINCT FROM (SELECT d.content_sha256 FROM private.transport_geography_datasets d
      WHERE d.transport_geography_version=approval.dataset_version) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Committed quote provenance differs from approval';
  END IF;
  PERFORM private.belt_b2_check_dataset(approval,false);
  RETURN QUERY SELECT p_invitation_id,approval.id,quote.id,quote.version,quote.pricing_policy_version,
    quote.seat_price_minor,quote.currency,quote.created_at,quote.expires_at,
    approval.classifier_name,approval.classifier_version,approval.classifier_build_sha256,
    approval.dataset_version,approval.dataset_sha256,approval.scope,approval.match_id,approval.match_version,
    approval.route_id,approval.route_version,evidence.id,evidence.version;
END;
$$;

REVOKE ALL ON FUNCTION public.get_belt_b2_invitation_scope_for_server(uuid,uuid,uuid),
  public.read_belt_b2_quote_for_server(uuid,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role,belt_b2_producer;
GRANT EXECUTE ON FUNCTION public.get_belt_b2_invitation_scope_for_server(uuid,uuid,uuid),
  public.read_belt_b2_quote_for_server(uuid,uuid,uuid) TO belt_b2_producer;

COMMIT;
