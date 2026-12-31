BEGIN;

-- One participant projection for both Activity tabs and exact invitation detail.
-- List mode walks history. Exact mode additionally resolves the authorized
-- preactivation proposal through the existing binding and eligibility reader.
CREATE FUNCTION public.get_my_movement_invitation_details(
  p_direction text DEFAULT NULL,
  p_invitation_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 20,
  p_before_created_at timestamptz DEFAULT NULL,
  p_before_id uuid DEFAULT NULL
)
RETURNS TABLE (
  invitation_id uuid, direction text, sender_name text, recipient_name text,
  invitation_status text, alignment_status text, journey_status text,
  origin_area text, destination_area text, earliest_departure_at timestamptz,
  latest_departure_at timestamptz, created_at timestamptz, pickup_state text, pickup_text text,
  proposal_id uuid, proposal_version integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $invitation_details$
DECLARE
  caller uuid := auth.uid();
BEGIN
  IF caller IS NULL OR NOT EXISTS (SELECT 1 FROM public.members m WHERE m.id = caller) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Authenticated member required';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20
    OR (p_invitation_id IS NULL AND (p_direction IS NULL OR p_direction NOT IN ('sent', 'received')))
    OR (p_invitation_id IS NOT NULL AND (p_direction IS NOT NULL OR p_before_id IS NOT NULL))
    OR (p_before_created_at IS NULL) IS DISTINCT FROM (p_before_id IS NULL)
    OR (p_before_created_at IS NOT NULL AND NOT isfinite(p_before_created_at)) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid movement invitation selection';
  END IF;

  RETURN QUERY
  WITH selected AS MATERIALIZED (
    SELECT o.id, o.movement_need_id, o.offering_member_id, n.member_id AS requester_id,
      o.status, o.created_at AS sent_at, o.proposed_pickup_area,
      n.earliest_departure_at AS earliest, n.latest_departure_at AS latest
    FROM public.movement_offers o
    JOIN public.movement_needs n ON n.id = o.movement_need_id
    WHERE o.offering_member_id <> n.member_id
      AND ((p_invitation_id IS NOT NULL AND o.id = p_invitation_id
            AND caller IN (o.offering_member_id, n.member_id))
        OR (p_invitation_id IS NULL
            AND ((p_direction = 'sent' AND o.offering_member_id = caller)
              OR (p_direction = 'received' AND n.member_id = caller))
            AND (p_before_id IS NULL OR (o.created_at, o.id) < (p_before_created_at, p_before_id))))
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT p_limit
  )
  SELECT x.id, CASE WHEN caller = x.offering_member_id THEN 'sent' ELSE 'received' END,
    CASE WHEN caller = x.offering_member_id OR revealed.subject_member_id = x.offering_member_id
      THEN nullif(btrim(sender.first_name), '') END,
    CASE WHEN caller = x.requester_id OR revealed.subject_member_id = x.requester_id
      THEN nullif(btrim(recipient.first_name), '') END,
    x.status, a.status, j.status, od.discovery_area_label, dd.discovery_area_label,
    x.earliest, x.latest, x.sent_at,
    CASE WHEN meeting.journey_id IS NOT NULL THEN 'selected'
      WHEN j.id IS NOT NULL AND (revealed.subject_member_id IS NULL OR j.started_at IS NOT NULL) THEN 'unavailable'
      WHEN nullif(btrim(x.proposed_pickup_area), '') IS NOT NULL THEN 'proposed'
      ELSE 'not_selected' END,
    CASE WHEN coord.journey_id IS NOT NULL THEN meeting.place_text END, proposal.proposal_id, proposal.proposal_version
  FROM selected x
  JOIN public.members sender ON sender.id = x.offering_member_id
  JOIN public.members recipient ON recipient.id = x.requester_id
  LEFT JOIN public.alignments a ON a.movement_offer_id = x.id AND a.movement_need_id = x.movement_need_id
    AND a.offering_member_id = x.offering_member_id AND a.member_needing_movement_id = x.requester_id
  LEFT JOIN public.journeys j ON j.alignment_id = a.id
  LEFT JOIN private.movement_need_locations ol ON ol.movement_need_id = x.movement_need_id AND ol.role = 'origin'
  LEFT JOIN private.trusted_location_discovery_areas od ON od.resolved_location_reference_id = ol.location_reference_id
  LEFT JOIN private.movement_need_locations dl ON dl.movement_need_id = x.movement_need_id AND dl.role = 'destination'
  LEFT JOIN private.trusted_location_discovery_areas dd ON dd.resolved_location_reference_id = dl.location_reference_id
  LEFT JOIN LATERAL private.post_activation_reveal_subjects(
    CASE WHEN a.id IS NOT NULL THEN x.movement_need_id END, caller
  ) revealed ON revealed.alignment_id = a.id AND revealed.subject_member_id =
    CASE WHEN caller = x.offering_member_id THEN x.requester_id ELSE x.offering_member_id END
  LEFT JOIN LATERAL private.movement_coordination_context(
    CASE WHEN p_invitation_id IS NOT NULL AND revealed.subject_member_id IS NOT NULL AND j.id IS NOT NULL
      THEN x.movement_need_id END
  ) coord ON coord.alignment_id = a.id AND coord.journey_id = j.id
  LEFT JOIN private.journey_meeting_points meeting ON meeting.journey_id = j.id AND revealed.subject_member_id IS NOT NULL
  LEFT JOIN LATERAL public.get_my_pending_offer_financial_proposal(
    CASE WHEN p_invitation_id IS NOT NULL AND x.status = 'pending' THEN x.id END
  ) proposal ON proposal.movement_offer_id = x.id AND proposal.movement_need_id = x.movement_need_id
    AND proposal.caller_role = CASE WHEN caller = x.offering_member_id THEN 'offerer' ELSE 'requester' END
  ORDER BY x.sent_at DESC, x.id DESC;
END;
$invitation_details$;

REVOKE ALL ON FUNCTION public.get_my_movement_invitation_details(text,uuid,integer,timestamptz,uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_movement_invitation_details(text,uuid,integer,timestamptz,uuid)
TO authenticated;

COMMIT;
