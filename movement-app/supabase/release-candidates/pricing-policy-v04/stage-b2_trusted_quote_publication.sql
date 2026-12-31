BEGIN;

-- Stage B2 candidate. Install only on the reviewed composition after 0110.
-- No approval row or producer membership is enabled by this migration.
DO $$
BEGIN
  IF current_user <> 'postgres' OR session_user <> 'postgres'
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles
      WHERE rolname='postgres' AND rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='BELT B2 requires the original non-superuser postgres migration login';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid IN (
      'public.record_pricing_quote_for_server(uuid,integer,text,numeric)'::regprocedure,
      'private.assert_pricing_quote_context(private.pricing_quotes)'::regprocedure)
      AND pg_catalog.pg_get_userbyid(p.proowner) <> current_user) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='BELT B2 requires the existing quote-function owner';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer'
    AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit))
    OR EXISTS (SELECT FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r
      ON r.oid IN (m.roleid,m.member) WHERE r.rolname='belt_b2_producer') THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='BELT B2 requires the pre-created unbound producer group';
  END IF;
END;
$$;

-- The verified local fixture uses a small synthetic extract. Keep the
-- production registry's GeoParquet requirement for every other family.
ALTER TABLE private.transport_geography_datasets
  DROP CONSTRAINT transport_geography_datasets_extract_format_check,
  ADD CONSTRAINT transport_geography_datasets_extract_format_check
    CHECK (extract_format='geoparquet' OR (extract_format='belt_fixture_json_v1'
      AND dataset_family='belt_synthetic_b2' AND theme='transportation' AND feature_type='segment'));

CREATE TABLE private.belt_b2_classifier_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  producer_login name NOT NULL CHECK (producer_login::text ~ '^belt_b2_fixture_[a-z0-9_]+$'),
  classifier_name text NOT NULL CHECK (classifier_name = 'belt_exact_fixture_corridor'),
  classifier_version text NOT NULL CHECK (classifier_version = '1'),
  classifier_build_sha256 text NOT NULL CHECK (classifier_build_sha256 ~ '^[0-9a-f]{64}$'),
  dataset_version text NOT NULL REFERENCES private.transport_geography_datasets(transport_geography_version),
  dataset_sha256 text NOT NULL CHECK (dataset_sha256 ~ '^[0-9a-f]{64}$'),
  scope text NOT NULL CHECK (scope = 'isolated_fixture'),
  match_id uuid NOT NULL,
  match_version integer NOT NULL CHECK (match_version > 0),
  route_id uuid NOT NULL,
  route_version integer NOT NULL CHECK (route_version > 0),
  corridor_distance_meters bigint NOT NULL CHECK (corridor_distance_meters BETWEEN 1 AND 100000),
  geographic_events jsonb NOT NULL CHECK (geographic_events = '[]'::jsonb),
  UNIQUE (producer_login, dataset_version, match_id, match_version, route_id, route_version)
);

CREATE TABLE private.belt_b2_geography_attestations (
  geography_id uuid PRIMARY KEY REFERENCES private.pricing_geography_evidence(id),
  geography_version integer NOT NULL CHECK (geography_version > 0),
  approval_id uuid NOT NULL REFERENCES private.belt_b2_classifier_approvals(id),
  attested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A superseded extract can subsequently be safety-revoked. The existing
-- 0063 terminal lifecycle remains immutable.
CREATE TABLE private.belt_b2_dataset_safety_revocations (
  dataset_version text PRIMARY KEY REFERENCES private.transport_geography_datasets(transport_geography_version),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE private.belt_b2_classifier_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.belt_b2_geography_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.belt_b2_dataset_safety_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.belt_b2_classifier_approvals, private.belt_b2_geography_attestations,
  private.belt_b2_dataset_safety_revocations FROM PUBLIC, anon, authenticated, service_role, belt_b2_producer;

CREATE INDEX belt_b2_live_proposal_quote_idx ON private.financial_proposals (pricing_quote_id,pricing_quote_version)
  WHERE status='current' AND financial_agreement_id IS NULL;

CREATE FUNCTION private.belt_b2_reject_history_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT pricing provenance history is immutable';
END;
$$;

CREATE TRIGGER belt_b2_approval_history BEFORE UPDATE OR DELETE OR TRUNCATE
  ON private.belt_b2_classifier_approvals FOR EACH STATEMENT EXECUTE FUNCTION private.belt_b2_reject_history_change();
CREATE TRIGGER belt_b2_attestation_history BEFORE UPDATE OR DELETE OR TRUNCATE
  ON private.belt_b2_geography_attestations FOR EACH STATEMENT EXECUTE FUNCTION private.belt_b2_reject_history_change();
CREATE TRIGGER belt_b2_revocation_history BEFORE UPDATE OR DELETE OR TRUNCATE
  ON private.belt_b2_dataset_safety_revocations FOR EACH STATEMENT EXECUTE FUNCTION private.belt_b2_reject_history_change();

CREATE FUNCTION private.belt_b2_lock_dataset_revocation()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- Registry administration takes this lock only. It does not walk quote,
  -- proposal, evidence or need rows while holding the dataset lock.
  PERFORM 1 FROM private.transport_geography_datasets d
    WHERE d.transport_geography_version=NEW.dataset_version FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Exact dataset unavailable for safety revocation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER belt_b2_lock_dataset_revocation BEFORE INSERT
  ON private.belt_b2_dataset_safety_revocations FOR EACH ROW EXECUTE FUNCTION private.belt_b2_lock_dataset_revocation();

CREATE FUNCTION private.belt_b2_check_dataset(p_approval private.belt_b2_classifier_approvals, p_new boolean)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d private.transport_geography_datasets%ROWTYPE;
BEGIN
  IF p_new THEN
    PERFORM private.assert_transport_geography_dataset(p_approval.dataset_version);
  END IF;
  SELECT x.* INTO d FROM private.transport_geography_datasets x
    WHERE x.transport_geography_version=p_approval.dataset_version FOR SHARE;
  IF NOT FOUND OR d.content_sha256 IS DISTINCT FROM p_approval.dataset_sha256
    OR d.dataset_family <> 'belt_synthetic_b2' OR d.extract_format <> 'belt_fixture_json_v1'
    OR d.status NOT IN ('approved','superseded')
    OR (p_new AND d.status <> 'approved')
    OR EXISTS (SELECT 1 FROM private.belt_b2_dataset_safety_revocations r
      WHERE r.dataset_version=p_approval.dataset_version) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT pricing dataset is not eligible';
  END IF;
END;
$$;

CREATE FUNCTION private.belt_b2_attested_approval(p_evidence private.pricing_geography_evidence, p_required boolean)
RETURNS private.belt_b2_classifier_approvals LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE approval private.belt_b2_classifier_approvals%ROWTYPE;
  attestation private.belt_b2_geography_attestations%ROWTYPE;
BEGIN
  SELECT x.* INTO attestation FROM private.belt_b2_geography_attestations x WHERE x.geography_id=p_evidence.id;
  IF NOT FOUND THEN
    IF p_required THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Exact trusted BELT geography attestation required';
    END IF;
    RETURN NULL;
  END IF;
  SELECT x.* INTO STRICT approval FROM private.belt_b2_classifier_approvals x WHERE x.id=attestation.approval_id;
  IF attestation.geography_version IS DISTINCT FROM p_evidence.version
    OR ROW(approval.match_id,approval.match_version,approval.route_id,approval.route_version,
      approval.classifier_name,approval.classifier_version,approval.dataset_version,
      approval.corridor_distance_meters,approval.geographic_events)
    IS DISTINCT FROM ROW(p_evidence.route_match_evidence_id,p_evidence.route_match_evidence_version,
      p_evidence.route_evidence_id,p_evidence.route_evidence_version,p_evidence.classifier_name,
      p_evidence.classifier_version,p_evidence.transport_geography_version,
      p_evidence.pricing_corridor_distance_meters,p_evidence.geographic_events) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT geography attestation binding differs';
  END IF;
  RETURN approval;
END;
$$;

CREATE FUNCTION private.belt_b2_current_proposal_uses_quote(p_quote_id uuid, p_quote_version integer)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM private.financial_proposals p
    WHERE p.pricing_quote_id=p_quote_id AND p.pricing_quote_version=p_quote_version
      AND p.status='current' AND p.expires_at>clock_timestamp() AND p.financial_agreement_id IS NULL)
$$;

CREATE FUNCTION private.belt_b2_protect_geography_commitments()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Supported geography writers already hold the canonical movement-need
  -- lock. Source invalidation can still fail the existing live quote checks.
  IF OLD.status='current' AND NEW.status='superseded' AND EXISTS (
    SELECT 1 FROM private.pricing_quotes q
    WHERE q.pricing_geography_evidence_id=OLD.id AND q.pricing_geography_evidence_version=OLD.version
      AND q.status='current' AND q.expires_at>clock_timestamp()
      AND (private.belt_b2_current_proposal_uses_quote(q.id,q.version)
        OR EXISTS (SELECT 1 FROM private.belt_b2_geography_attestations t
          JOIN private.belt_b2_classifier_approvals a ON a.id=t.approval_id
          JOIN private.transport_geography_datasets d ON d.transport_geography_version=a.dataset_version
          WHERE t.geography_id=OLD.id AND d.status IN ('approved','superseded')
            AND NOT EXISTS (SELECT 1 FROM private.belt_b2_dataset_safety_revocations r
              WHERE r.dataset_version=d.transport_geography_version)))
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Existing live pricing commitment protects geography evidence';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER belt_b2_protect_geography_commitments BEFORE UPDATE OF status
  ON private.pricing_geography_evidence FOR EACH ROW EXECUTE FUNCTION private.belt_b2_protect_geography_commitments();

CREATE OR REPLACE FUNCTION private.assert_pricing_quote_context(p private.pricing_quotes)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE e private.pricing_geography_evidence%ROWTYPE;
  approval private.belt_b2_classifier_approvals%ROWTYPE;
  dataset_status text;
BEGIN
  SELECT x.* INTO e FROM private.pricing_geography_evidence x WHERE x.id=p.pricing_geography_evidence_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Exact pricing geography evidence unavailable';
  END IF;
  IF ROW(p.pricing_geography_evidence_version,p.movement_need_id,p.requesting_member_id,
      p.offering_member_id,p.offering_movement_intent_id,p.offering_intent_version,p.state_location_reference_id)
    IS DISTINCT FROM ROW(e.version,e.movement_need_id,e.requesting_member_id,
      e.offering_member_id,e.offering_movement_intent_id,e.offering_intent_version,e.state_location_reference_id) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Quote does not match exact pricing geography bindings';
  END IF;
  -- Owns READ COMMITTED and need -> endpoints -> intent -> route -> match ->
  -- geography locks and fresh eligibility. Do not take a quote lock first.
  PERFORM private.assert_pricing_geography_evidence(e.id);
  SELECT x.* INTO STRICT e FROM private.pricing_geography_evidence x WHERE x.id=p.pricing_geography_evidence_id FOR SHARE;
  IF e.pricing_range_supported IS DISTINCT FROM true
    OR e.pricing_corridor_distance_meters<=0 OR e.pricing_corridor_distance_meters>100000 THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Quote requires supported pricing geography evidence';
  END IF;
  IF p.status IS DISTINCT FROM 'current' OR p.created_at IS NULL OR NOT isfinite(p.created_at)
    OR p.expires_at IS NULL OR NOT isfinite(p.expires_at)
    OR p.expires_at<=p.created_at OR p.expires_at<=clock_timestamp() OR p.expires_at>e.expires_at THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Quote lifecycle or evidence-bounded timestamps invalid';
  END IF;
  approval:=private.belt_b2_attested_approval(e,p.pricing_policy_version='belt_pricing_v0_4');
  IF approval.id IS NOT NULL THEN
    PERFORM private.belt_b2_check_dataset(approval,false);
  ELSE
    -- Legacy evidence may predate the dataset registry. If its exact token is
    -- registered, the same safety revocation applies to new consent and use.
    SELECT d.status INTO dataset_status FROM private.transport_geography_datasets d
      WHERE d.transport_geography_version=e.transport_geography_version FOR SHARE;
    IF FOUND AND (dataset_status='retired' OR EXISTS (SELECT 1 FROM private.belt_b2_dataset_safety_revocations r
      WHERE r.dataset_version=e.transport_geography_version)) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT pricing dataset is not eligible';
    END IF;
  END IF;
END;
$function$;

CREATE FUNCTION private.belt_b2_persist_quote(p_quote private.pricing_quotes)
RETURNS TABLE (quote_id uuid, quote_version integer, quote_created_at timestamptz, quote_expires_at timestamptz)
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  q private.pricing_quotes%ROWTYPE := p_quote;
  e private.pricing_geography_evidence%ROWTYPE;
  approval private.belt_b2_classifier_approvals%ROWTYPE;
  previous private.pricing_quotes%ROWTYPE;
  replay_count bigint;
  next_version bigint;
BEGIN
  -- The context takes need/dependency locks and then the attested dataset
  -- SHARE lock. Both writers take quote history locks in the same order.
  PERFORM private.assert_pricing_quote_context(q);
  PERFORM x.id FROM private.pricing_quotes x
  WHERE x.movement_need_id=q.movement_need_id
    AND x.offering_movement_intent_id=q.offering_movement_intent_id
  ORDER BY x.version FOR UPDATE;
  PERFORM private.assert_pricing_quote_context(q);

  SELECT x.* INTO previous FROM private.pricing_quotes x
  WHERE x.movement_need_id=q.movement_need_id
    AND x.offering_movement_intent_id=q.offering_movement_intent_id AND x.status='current';
  IF FOUND AND previous.pricing_policy_version IS DISTINCT FROM q.pricing_policy_version THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Conflicting current pricing policy';
  END IF;

  SELECT count(*) INTO replay_count FROM private.pricing_quotes x
  WHERE x.pricing_geography_evidence_id=q.pricing_geography_evidence_id
    AND x.pricing_geography_evidence_version=q.pricing_geography_evidence_version
    AND x.pricing_policy_version=q.pricing_policy_version;
  IF replay_count > 1 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Ambiguous pricing quote replay history';
  END IF;
  IF replay_count = 1 THEN
    SELECT x.* INTO STRICT previous FROM private.pricing_quotes x
    WHERE x.pricing_geography_evidence_id=q.pricing_geography_evidence_id
      AND x.pricing_geography_evidence_version=q.pricing_geography_evidence_version
      AND x.pricing_policy_version=q.pricing_policy_version;
    IF (to_jsonb(previous)-ARRAY['id','version','created_at','expires_at','status'])
      IS DISTINCT FROM (to_jsonb(q)-ARRAY['id','version','created_at','expires_at','status']) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Pricing quote replay payload mismatch';
    END IF;
    PERFORM private.assert_pricing_quote(previous.id);
    RETURN QUERY SELECT previous.id,previous.version,previous.created_at,previous.expires_at;
    RETURN;
  END IF;
  IF previous.id IS NOT NULL AND private.belt_b2_current_proposal_uses_quote(previous.id,previous.version) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Existing live proposal protects pricing quote';
  END IF;
  SELECT x.* INTO STRICT e FROM private.pricing_geography_evidence x WHERE x.id=q.pricing_geography_evidence_id;
  approval:=private.belt_b2_attested_approval(e,q.pricing_policy_version='belt_pricing_v0_4');
  IF approval.id IS NOT NULL THEN
    PERFORM private.belt_b2_check_dataset(approval,true);
  ELSIF EXISTS (SELECT 1 FROM private.transport_geography_datasets d
    WHERE d.transport_geography_version=e.transport_geography_version
      AND (d.status<>'approved' OR d.dataset_family='belt_synthetic_b2')) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT pricing dataset is not eligible for new publication';
  END IF;

  SELECT coalesce(max(x.version)::bigint,0)+1 INTO next_version
  FROM private.pricing_quotes x WHERE x.movement_need_id=q.movement_need_id
    AND x.offering_movement_intent_id=q.offering_movement_intent_id;
  IF next_version > 2147483647 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Pricing quote version exhausted';
  END IF;
  q.id:=gen_random_uuid();
  q.version:=next_version::integer;
  q.created_at:=clock_timestamp();
  PERFORM private.assert_pricing_quote_context(q);
  UPDATE private.pricing_quotes x SET status='superseded'
  WHERE x.movement_need_id=q.movement_need_id
    AND x.offering_movement_intent_id=q.offering_movement_intent_id AND x.status='current';
  INSERT INTO private.pricing_quotes SELECT q.*;
  PERFORM private.assert_pricing_quote(q.id);
  RETURN QUERY SELECT q.id,q.version,q.created_at,q.expires_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_pricing_quote_for_server(
  p_pricing_geography_evidence_id uuid,
  p_expected_pricing_geography_evidence_version integer,
  p_pricing_policy_version text,
  p_seat_price_minor numeric
)
RETURNS TABLE (
  quote_id uuid,
  quote_version integer,
  quote_created_at timestamptz,
  quote_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  e private.pricing_geography_evidence%ROWTYPE;
  q private.pricing_quotes%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='25000', MESSAGE='Pricing quote producer requires READ COMMITTED';
  END IF;
  IF p_pricing_geography_evidence_id IS NULL
    OR p_expected_pricing_geography_evidence_version IS NULL
    OR p_pricing_policy_version IS NULL OR p_seat_price_minor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='22004', MESSAGE='Complete trusted pricing quote result required';
  END IF;
  -- Numeric input is exact: reject fractions before bigint conversion. Callers
  -- must preserve decimal precision in transport; never pass a JS float price.
  IF p_expected_pricing_geography_evidence_version < 1
    OR p_pricing_policy_version <> 'trusted_server_result_infrastructure_v1'
    OR p_seat_price_minor::text IN ('NaN','Infinity','-Infinity')
    OR p_seat_price_minor <= 0 OR p_seat_price_minor > 9223372036854775807::numeric
    OR p_seat_price_minor <> trunc(p_seat_price_minor) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Unsupported policy or invalid trusted quote input';
  END IF;

  -- Preliminary read discovers immutable bindings only; take no quote lock.
  SELECT x.* INTO e FROM private.pricing_geography_evidence x
  WHERE x.id=p_pricing_geography_evidence_id;
  IF NOT FOUND OR e.version IS DISTINCT FROM p_expected_pricing_geography_evidence_version THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Exact pricing geography evidence unavailable';
  END IF;
  q.pricing_geography_evidence_id:=e.id;
  q.pricing_geography_evidence_version:=e.version;
  q.movement_need_id:=e.movement_need_id;
  q.requesting_member_id:=e.requesting_member_id;
  q.offering_member_id:=e.offering_member_id;
  q.offering_movement_intent_id:=e.offering_movement_intent_id;
  q.offering_intent_version:=e.offering_intent_version;
  q.state_location_reference_id:=e.state_location_reference_id;
  q.pricing_policy_version:=p_pricing_policy_version;
  q.currency:='NGN';
  q.seat_price_minor:=p_seat_price_minor::bigint;
  q.status:='current';
  q.created_at:=clock_timestamp();
  q.expires_at:=e.expires_at;

  RETURN QUERY SELECT * FROM private.belt_b2_persist_quote(q);
END;
$$;

CREATE FUNCTION private.belt_b2_producer_approval(p_id uuid)
RETURNS private.belt_b2_classifier_approvals LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE approval private.belt_b2_classifier_approvals%ROWTYPE;
BEGIN
  SELECT x.* INTO approval FROM private.belt_b2_classifier_approvals x WHERE x.id=p_id;
  -- SECURITY DEFINER changes current_user, so bind the authenticated login
  -- separately from the function's dedicated execute-grant boundary.
  IF NOT FOUND OR approval.producer_login IS DISTINCT FROM session_user::name THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Exact approved BELT producer required';
  END IF;
  RETURN approval;
END;
$$;

CREATE FUNCTION public.get_belt_b2_classification_context(p_approval_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE approval private.belt_b2_classifier_approvals%ROWTYPE; source jsonb;
BEGIN
  approval:=private.belt_b2_producer_approval(p_approval_id);
  SELECT to_jsonb(c) INTO STRICT source FROM public.get_pricing_classification_context_for_server(
    approval.match_id,approval.match_version,approval.route_id,approval.route_version) c;
  RETURN jsonb_build_object('classification',source,'buildSha256',approval.classifier_build_sha256,
    'datasetVersion',approval.dataset_version,'datasetSha256',approval.dataset_sha256,'scope',approval.scope);
END;
$$;

CREATE FUNCTION private.belt_b2_publish_quote(p_evidence_id uuid, p_evidence_version integer)
RETURNS TABLE (quote_id uuid, quote_version integer, quote_created_at timestamptz, quote_expires_at timestamptz)
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE e private.pricing_geography_evidence%ROWTYPE; q private.pricing_quotes%ROWTYPE;
BEGIN
  SELECT x.* INTO e FROM private.pricing_geography_evidence x WHERE x.id=p_evidence_id;
  IF NOT FOUND OR e.version IS DISTINCT FROM p_evidence_version THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Exact pricing geography evidence unavailable';
  END IF;
  q.pricing_geography_evidence_id:=e.id;
  q.pricing_geography_evidence_version:=e.version;
  q.movement_need_id:=e.movement_need_id;
  q.requesting_member_id:=e.requesting_member_id;
  q.offering_member_id:=e.offering_member_id;
  q.offering_movement_intent_id:=e.offering_movement_intent_id;
  q.offering_intent_version:=e.offering_intent_version;
  q.state_location_reference_id:=e.state_location_reference_id;
  q.pricing_policy_version:='belt_pricing_v0_4';
  q.currency:='NGN';
  q.seat_price_minor:=private.calculate_belt_pricing_v04_seat_price_for_evidence(e.id,e.version);
  q.status:='current';
  q.created_at:=clock_timestamp();
  q.expires_at:=e.expires_at;
  RETURN QUERY SELECT * FROM private.belt_b2_persist_quote(q);
END;
$$;

CREATE FUNCTION public.publish_belt_b2_quote_for_server(
  p_approval_id uuid, p_build_sha256 text, p_dataset_sha256 text,
  p_match_id uuid, p_match_version integer, p_route_id uuid, p_route_version integer,
  p_distance_meters bigint, p_events jsonb
)
RETURNS TABLE (quote_id uuid, quote_version integer, quote_created_at timestamptz, quote_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  approval private.belt_b2_classifier_approvals%ROWTYPE;
  old_evidence private.pricing_geography_evidence%ROWTYPE;
  existing_approval private.belt_b2_classifier_approvals%ROWTYPE;
  evidence record;
  need_id uuid;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='25000', MESSAGE='BELT quote publication requires READ COMMITTED';
  END IF;
  approval:=private.belt_b2_producer_approval(p_approval_id);
  IF ROW(p_build_sha256,p_dataset_sha256,p_match_id,p_match_version,p_route_id,p_route_version,p_distance_meters,p_events)
    IS DISTINCT FROM ROW(approval.classifier_build_sha256,approval.dataset_sha256,
      approval.match_id,approval.match_version,approval.route_id,approval.route_version,
      approval.corridor_distance_meters,approval.geographic_events) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT classifier, dataset, source or result differs from approval';
  END IF;

  -- Exact context first. Its canonical need lock serializes discovery with
  -- 0060, so an old label-only row cannot be adopted as attested evidence.
  SELECT m.movement_need_id INTO STRICT need_id
    FROM private.trusted_route_match_evidence m WHERE m.id=p_match_id;
  PERFORM 1 FROM public.movement_needs n WHERE n.id=need_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT pricing movement need unavailable';
  END IF;
  PERFORM 1 FROM public.get_pricing_classification_context_for_server(
    p_match_id,p_match_version,p_route_id,p_route_version);
  SELECT x.* INTO old_evidence FROM private.pricing_geography_evidence x
    WHERE x.route_match_evidence_id=p_match_id AND x.classifier_name=approval.classifier_name
      AND x.classifier_version=approval.classifier_version AND x.transport_geography_version=approval.dataset_version;
  IF FOUND THEN
    existing_approval:=private.belt_b2_attested_approval(old_evidence,true);
    IF existing_approval.id IS DISTINCT FROM approval.id THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT geography replay approval differs';
    END IF;
  END IF;

  SELECT * INTO STRICT evidence FROM public.record_pricing_geography_evidence_for_server(
    p_match_id,p_match_version,p_route_id,p_route_version,p_distance_meters,p_events,
    approval.classifier_name,approval.classifier_version,approval.dataset_version);
  IF old_evidence.id IS NULL THEN
    -- Acquire the approval-row lock after canonical geography locks and
    -- before any quote-history locks. A failed check rolls geography back.
    PERFORM private.belt_b2_check_dataset(approval,true);
    INSERT INTO private.belt_b2_geography_attestations(geography_id,geography_version,approval_id)
      VALUES(evidence.pricing_geography_evidence_id,evidence.pricing_geography_evidence_version,approval.id);
  ELSIF evidence.pricing_geography_evidence_id IS DISTINCT FROM old_evidence.id THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='BELT geography replay identity differs';
  END IF;
  RETURN QUERY SELECT * FROM private.belt_b2_publish_quote(
    evidence.pricing_geography_evidence_id,evidence.pricing_geography_evidence_version);
END;
$$;

REVOKE ALL ON FUNCTION
  private.belt_b2_reject_history_change(),
  private.belt_b2_lock_dataset_revocation(),
  private.belt_b2_check_dataset(private.belt_b2_classifier_approvals,boolean),
  private.belt_b2_attested_approval(private.pricing_geography_evidence,boolean),
  private.belt_b2_current_proposal_uses_quote(uuid,integer),
  private.belt_b2_protect_geography_commitments(),
  private.belt_b2_persist_quote(private.pricing_quotes),
  private.belt_b2_producer_approval(uuid),
  private.belt_b2_publish_quote(uuid,integer),
  public.get_belt_b2_classification_context(uuid),
  public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)
FROM PUBLIC, anon, authenticated, service_role, belt_b2_producer;
GRANT EXECUTE ON FUNCTION public.get_belt_b2_classification_context(uuid),
  public.publish_belt_b2_quote_for_server(uuid,text,text,uuid,integer,uuid,integer,bigint,jsonb)
TO belt_b2_producer;

COMMIT;
