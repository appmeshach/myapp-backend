BEGIN;

-- The trusted caller must authenticate the initiating member independently.
-- This entry accepts an existing quote selector, never a price or classification.
CREATE FUNCTION public.issue_pending_offer_proposal_from_quote_for_server(
  p_member_id uuid,
  p_movement_offer_id uuid,
  p_movement_need_id uuid,
  p_availability_id uuid,
  p_pricing_quote_id uuid,
  p_expected_quote_version integer
)
RETURNS TABLE (
  movement_offer_id uuid,
  movement_need_id uuid,
  availability_id uuid,
  proposal_id uuid,
  proposal_version integer,
  proposal_expires_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $pending_quote$
DECLARE
  binding private.movement_offer_availability_bindings%ROWTYPE;
  quote private.pricing_quotes%ROWTYPE;
  snapshot record;
  issued record;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = '25000', MESSAGE = 'Pending offer proposal requires READ COMMITTED';
  END IF;
  IF p_member_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.members m WHERE m.id = p_member_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Verified movement principal required';
  END IF;
  IF p_movement_offer_id IS NULL OR p_movement_need_id IS NULL OR p_availability_id IS NULL
    OR p_pricing_quote_id IS NULL OR p_expected_quote_version IS NULL OR p_expected_quote_version < 1 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Exact pending offer and quote selectors required';
  END IF;

  -- Prove the principals and the immutable offer tuple before acquiring locks.
  SELECT b.* INTO binding
  FROM private.movement_offer_availability_bindings b
  JOIN public.movement_offers o ON o.id = b.movement_offer_id
  JOIN public.movement_needs n ON n.id = b.movement_need_id
  WHERE b.movement_offer_id = p_movement_offer_id AND b.movement_need_id = p_movement_need_id
    AND b.availability_id = p_availability_id AND o.movement_need_id = n.id
    AND b.offering_member_id = o.offering_member_id AND p_member_id IN (o.offering_member_id, n.member_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Exact participant offer unavailable';
  END IF;

  -- Reject cross-need/intent quotes before the pricing assertion can acquire
  -- any foreign locks. The quote's source identifiers and version are immutable.
  SELECT q.* INTO quote
  FROM private.pricing_quotes q
  JOIN public.movement_needs n ON n.id = q.movement_need_id
  WHERE q.id = p_pricing_quote_id AND q.version = p_expected_quote_version
    AND q.movement_need_id = p_movement_need_id AND q.requesting_member_id = n.member_id
    AND q.offering_member_id = binding.offering_member_id
    AND q.offering_movement_intent_id = binding.offering_movement_intent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Exact offer pricing quote unavailable';
  END IF;

  -- Retain the same lock order as issuance and consent. Validate the live offer
  -- and lock its quote before the snapshot writer can lock snapshot history.
  PERFORM private.assert_movement_offer_availability_binding(p_movement_offer_id);
  PERFORM private.assert_pricing_quote(quote.id);
  SELECT s.* INTO STRICT snapshot FROM public.record_movement_context_snapshot_for_server(p_movement_offer_id) s;
  SELECT p.* INTO STRICT issued FROM public.issue_financial_proposal_for_server(
    quote.id, p_expected_quote_version, snapshot.snapshot_id, snapshot.snapshot_version) p;
  IF issued.proposal_status <> 'current' OR issued.proposal_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Current pending offer proposal required';
  END IF;
  RETURN QUERY SELECT p_movement_offer_id, p_movement_need_id, p_availability_id,
    issued.proposal_id, issued.proposal_version, issued.proposal_expires_at;
END;
$pending_quote$;

REVOKE ALL ON FUNCTION public.issue_pending_offer_proposal_from_quote_for_server(uuid,uuid,uuid,uuid,uuid,integer)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.issue_pending_offer_proposal_from_quote_for_server(uuid,uuid,uuid,uuid,uuid,integer)
TO service_role;

COMMIT;
