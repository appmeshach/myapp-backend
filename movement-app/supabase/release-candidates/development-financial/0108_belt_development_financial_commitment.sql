BEGIN;

CREATE FUNCTION public.issue_development_financial_commitment_for_server(
  p_invitation_id uuid,
  p_need_id uuid,
  p_availability_id uuid,
  p_requester_id uuid,
  p_offerer_id uuid,
  p_actor_id uuid,
  p_geography_id uuid,
  p_geography_version integer,
  p_policy_version text,
  p_seat_price_minor numeric
)
RETURNS TABLE (movement_offer_id uuid, proposal_id uuid, proposal_version integer)
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path = ''
SET statement_timeout = '10s'
SET lock_timeout = '8s'
AS $issue$
  WITH bound AS MATERIALIZED (
    SELECT b.movement_offer_id, b.movement_need_id, b.availability_id,
      g.id AS geography_id, g.version AS geography_version
    FROM private.movement_offer_availability_bindings b
    JOIN private.movement_offer_route_match_bindings m ON m.movement_offer_id = b.movement_offer_id
      AND m.movement_need_id = b.movement_need_id AND m.offering_member_id = b.offering_member_id
      AND m.offering_movement_intent_id = b.offering_movement_intent_id
    JOIN private.pricing_geography_evidence g ON g.route_match_evidence_id = m.route_match_evidence_id
      AND g.route_match_evidence_version = m.route_match_evidence_version
      AND g.movement_need_id = b.movement_need_id
      AND g.offering_movement_intent_id = b.offering_movement_intent_id
      AND g.offering_member_id = b.offering_member_id
    WHERE current_user = 'service_role'
      AND current_setting('transaction_isolation') = 'read committed'
      AND b.movement_offer_id = p_invitation_id AND b.movement_need_id = p_need_id
      AND b.availability_id = p_availability_id
      AND g.requesting_member_id = p_requester_id AND b.offering_member_id = p_offerer_id
      AND p_requester_id <> p_offerer_id AND p_actor_id IN (p_requester_id, p_offerer_id)
      AND g.id = p_geography_id AND g.version = p_geography_version
      AND g.status = 'current' AND g.expires_at > clock_timestamp()
      AND p_policy_version = 'trusted_server_result_infrastructure_v1'
      AND p_seat_price_minor BETWEEN 1 AND 9223372036854775807
      AND p_seat_price_minor = trunc(p_seat_price_minor)
  ), locked AS MATERIALIZED (
    -- Take the existing snapshot producer's stronger dependency locks first.
    -- Materialization makes the quote writer depend on that operation.
    SELECT b.* FROM bound b
    CROSS JOIN LATERAL public.record_movement_context_snapshot_for_server(b.movement_offer_id) s
  ), quote AS MATERIALIZED (
    SELECT b.movement_offer_id, b.movement_need_id, b.availability_id, q.quote_id, q.quote_version
    FROM locked b CROSS JOIN LATERAL public.record_pricing_quote_for_server(
      b.geography_id, b.geography_version, p_policy_version, p_seat_price_minor) q
  )
  SELECT p.movement_offer_id, p.proposal_id, p.proposal_version
  FROM quote q CROSS JOIN LATERAL public.issue_pending_offer_proposal_from_quote_for_server(
    p_actor_id, q.movement_offer_id, q.movement_need_id, q.availability_id, q.quote_id, q.quote_version) p
$issue$;

REVOKE ALL ON FUNCTION public.issue_development_financial_commitment_for_server(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, integer, text, numeric
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.issue_development_financial_commitment_for_server(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, integer, text, numeric
) TO service_role;

COMMIT;
