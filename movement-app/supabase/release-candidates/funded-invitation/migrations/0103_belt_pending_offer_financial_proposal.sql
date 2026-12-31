BEGIN;

-- Resolve one pending invitation before exposing the existing proposal reader.
-- Only the two movement principals can enter the canonical dependency checks.
CREATE FUNCTION public.get_my_pending_offer_financial_proposal(p_movement_offer_id uuid)
RETURNS TABLE (
  movement_offer_id uuid,
  movement_need_id uuid,
  availability_id uuid,
  proposal_id uuid,
  proposal_version integer,
  caller_role text,
  seat_price_minor bigint,
  requester_total_minor bigint,
  requester_platform_share_minor bigint,
  offering_platform_share_minor bigint,
  offering_final_net_minor bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $pending_offer$
DECLARE
  caller uuid := auth.uid();
  offer public.movement_offers%ROWTYPE;
  need public.movement_needs%ROWTYPE;
  binding private.movement_offer_availability_bindings%ROWTYPE;
  proposal private.financial_proposals%ROWTYPE;
  context private.movement_context_snapshots%ROWTYPE;
  quote private.pricing_quotes%ROWTYPE;
  economics record;
BEGIN
  IF caller IS NULL OR p_movement_offer_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM public.members m WHERE m.id = caller) THEN RETURN; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = '25000', MESSAGE = 'Pending offer review requires READ COMMITTED';
  END IF;

  SELECT o.* INTO offer FROM public.movement_offers o WHERE o.id = p_movement_offer_id AND o.status = 'pending';
  IF NOT FOUND THEN RETURN; END IF;
  SELECT n.* INTO need FROM public.movement_needs n WHERE n.id = offer.movement_need_id AND n.status = 'discoverable';
  IF NOT FOUND OR caller NOT IN (need.member_id, offer.offering_member_id) THEN RETURN; END IF;

  -- Before offerer consent, proposal.movement_offer_id is null by design.
  -- The immutable snapshot already binds the exact offer and its support.
  SELECT p.* INTO STRICT proposal
  FROM private.financial_proposals p
  JOIN private.movement_context_snapshots s
    ON s.id = p.movement_context_snapshot_id AND s.version = p.movement_context_snapshot_version
  WHERE s.movement_offer_id = offer.id
    AND p.movement_need_id = need.id AND p.member_needing_movement_id = need.member_id
    AND p.offering_member_id = offer.offering_member_id
    AND p.status = 'current' AND p.expires_at > clock_timestamp();

  -- Same dependency lock order as the issuer and consent RPCs. These
  -- assertions read and lock the exact graph without reserving capacity.
  PERFORM private.assert_movement_offer_availability_binding(offer.id);
  PERFORM private.assert_pricing_quote(proposal.pricing_quote_id);
  SELECT s.* INTO STRICT context FROM private.movement_context_snapshots s WHERE s.id = proposal.movement_context_snapshot_id;
  PERFORM private.assert_movement_context_snapshot_offer_binding(context);
  PERFORM private.assert_movement_context_snapshot(context.id);
  SELECT p.* INTO STRICT proposal FROM private.financial_proposals p WHERE p.id = proposal.id FOR UPDATE;
  IF proposal.status <> 'current' OR NOT isfinite(proposal.expires_at) OR proposal.expires_at <= clock_timestamp()
    OR proposal.requester_accepted_at IS NOT NULL OR proposal.alignment_id IS NOT NULL
    OR proposal.financial_agreement_id IS NOT NULL OR proposal.materialized_at IS NOT NULL
    OR (proposal.movement_offer_id IS NOT NULL AND proposal.movement_offer_id <> offer.id)
    OR (proposal.offering_accepted_at IS NULL) IS DISTINCT FROM (proposal.movement_offer_id IS NULL) THEN RETURN; END IF;
  PERFORM private.assert_financial_proposal_quote_binding(proposal);
  PERFORM private.assert_financial_proposal_movement_context_binding(proposal);
  PERFORM private.assert_financial_proposal_source_compatibility(proposal);
  PERFORM private.assert_financial_proposal_context(proposal.id);
  PERFORM private.assert_financial_proposal_snapshot_roster(proposal.id);

  SELECT b.* INTO STRICT binding FROM private.movement_offer_availability_bindings b WHERE b.movement_offer_id = offer.id;
  SELECT q.* INTO STRICT quote FROM private.pricing_quotes q WHERE q.id = proposal.pricing_quote_id;
  SELECT * INTO STRICT economics FROM private.calculate_financial_proposal_economics(
    quote.seat_price_minor, proposal.people_count, proposal.financial_model_version, proposal.platform_fee_allocation_policy_version);
  IF clock_timestamp() >= proposal.expires_at THEN RETURN; END IF;
  RETURN QUERY SELECT offer.id, need.id, binding.availability_id, proposal.id, proposal.version,
    CASE WHEN caller = need.member_id THEN 'requester'::text ELSE 'offerer'::text END,
    quote.seat_price_minor, economics.gross_requester_total_minor, economics.requester_platform_share_minor,
    economics.offering_platform_share_minor, economics.offering_final_net_minor;
EXCEPTION WHEN no_data_found OR check_violation OR insufficient_privilege THEN
  RETURN;
END;
$pending_offer$;

REVOKE ALL ON FUNCTION public.get_my_pending_offer_financial_proposal(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_pending_offer_financial_proposal(uuid) TO authenticated;

COMMIT;
