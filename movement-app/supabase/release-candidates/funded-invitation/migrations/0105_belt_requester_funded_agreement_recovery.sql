BEGIN;

CREATE FUNCTION public.get_my_requester_funded_agreement(p_movement_need_id uuid)
RETURNS TABLE (
  movement_need_id uuid,
  movement_offer_id uuid,
  proposal_id uuid,
  proposal_version integer,
  alignment_id uuid,
  financial_agreement_id uuid,
  agreement_version integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $recovery$
DECLARE
  caller uuid := auth.uid();
  proposal private.financial_proposals%ROWTYPE;
  agreement private.financial_agreements%ROWTYPE;
BEGIN
  IF caller IS NULL OR p_movement_need_id IS NULL THEN RETURN; END IF;

  -- A unique result is required. The exact original materialization, not the
  -- newest proposal or an unrelated agreement for this member, is authoritative.
  BEGIN
    SELECT p.* INTO STRICT proposal
    FROM private.financial_proposals AS p
    JOIN public.alignments AS a ON a.id = p.alignment_id
    WHERE p.movement_need_id = p_movement_need_id
      AND p.member_needing_movement_id = caller
      AND a.movement_need_id = p_movement_need_id
      AND a.member_needing_movement_id = caller
      AND a.status IN ('awaiting_activation_payment', 'activated', 'in_progress')
      AND p.status = 'current'
      AND p.financial_agreement_id IS NOT NULL;
  EXCEPTION WHEN no_data_found THEN
    RETURN;
  END;

  -- Reuse the exact graph/ownership validator and its existing lock order.
  agreement := private.movement_funding_agreement(proposal.financial_agreement_id, caller);
  RETURN QUERY
  SELECT proposal.movement_need_id, proposal.movement_offer_id, proposal.id, proposal.version,
         agreement.alignment_id, agreement.id, agreement.version
  FROM public.alignments AS a
  WHERE a.id = agreement.alignment_id
    AND a.status IN ('awaiting_activation_payment', 'activated', 'in_progress')
    AND agreement.status = 'current';
END;
$recovery$;

REVOKE ALL ON FUNCTION public.get_my_requester_funded_agreement(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_requester_funded_agreement(uuid) TO authenticated;

COMMIT;
