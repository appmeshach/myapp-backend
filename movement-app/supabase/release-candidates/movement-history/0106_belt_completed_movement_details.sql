BEGIN;

CREATE FUNCTION public.get_my_completed_movement_details(p_movement_need_ids uuid[] DEFAULT NULL)
RETURNS TABLE (
  movement_need_id uuid, viewer_role text, participants jsonb, origin_area text, destination_area text,
  earliest_departure_at timestamptz, latest_departure_at timestamptz,
  started_at timestamptz, completed_at timestamptz,
  commitment_minor text, settlement_status text, settled_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $history$
DECLARE
  caller uuid := auth.uid();
  need uuid;
  selected uuid[] := p_movement_need_ids;
BEGIN
  IF caller IS NULL OR NOT EXISTS (SELECT 1 FROM public.members m WHERE m.id=caller) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Authenticated member required';
  END IF;
  IF cardinality(selected) > 50 OR array_position(selected, NULL::uuid) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='Invalid completed movement selection';
  END IF;
  IF selected IS NULL THEN
    SELECT coalesce(array_agg(recent.id),ARRAY[]::uuid[]) INTO selected
    FROM (
      SELECT a.movement_need_id AS id
      FROM public.alignments a JOIN public.journeys j ON j.alignment_id=a.id
      WHERE caller IN (a.offering_member_id,a.member_needing_movement_id)
        AND a.status='completed' AND j.status='completed' AND isfinite(j.completed_at)
      ORDER BY j.completed_at DESC,a.movement_need_id DESC LIMIT 20
    ) recent;
  END IF;
  -- Take existing read locks in a consistent order across batched requests.
  FOR need IN SELECT DISTINCT x.id FROM unnest(selected) AS x(id) ORDER BY x.id LOOP
    IF NOT EXISTS (SELECT 1 FROM public.alignments a WHERE a.movement_need_id=need
      AND a.status='completed' AND caller IN (a.offering_member_id,a.member_needing_movement_id)) THEN CONTINUE; END IF;
    RETURN QUERY
    SELECT n.id, CASE WHEN c.offering_id=caller THEN 'offerer' ELSE 'requester' END,
      coalesce(people.subjects,'[]'::jsonb),origin.discovery_area_label,destination.discovery_area_label,
      CASE WHEN receipt.alignment_id IS NOT NULL THEN p.earliest_departure_at ELSE n.earliest_departure_at END,
      CASE WHEN receipt.alignment_id IS NOT NULL THEN p.latest_departure_at ELSE n.latest_departure_at END,
      j.started_at,j.completed_at,CASE WHEN g.id IS NOT NULL
        THEN (SELECT funding.required_minor::text FROM private.movement_funding_evidence(g) funding) END,
      CASE WHEN receipt.alignment_id IS NOT NULL THEN 'settled' ELSE legacy.settlement_status END,
      CASE WHEN receipt.alignment_id IS NOT NULL THEN receipt.completed_at ELSE legacy.settled_at END
    FROM private.movement_coordination_context(need) c
    JOIN public.alignments a ON a.id=c.alignment_id AND a.status='completed' AND a.movement_need_id=need
    JOIN public.movement_needs n ON n.id=need
    JOIN public.journeys j ON j.id=c.journey_id AND j.alignment_id=a.id
    LEFT JOIN private.movement_need_locations ol ON ol.movement_need_id=n.id AND ol.role='origin'
    LEFT JOIN private.trusted_location_discovery_areas origin ON origin.resolved_location_reference_id=ol.location_reference_id
    LEFT JOIN private.movement_need_locations dl ON dl.movement_need_id=n.id AND dl.role='destination'
    LEFT JOIN private.trusted_location_discovery_areas destination ON destination.resolved_location_reference_id=dl.location_reference_id
    LEFT JOIN private.funded_movement_completions receipt ON receipt.alignment_id=a.id AND receipt.journey_id=j.id
    LEFT JOIN private.financial_agreements g ON g.id=receipt.financial_agreement_id AND g.alignment_id=a.id
    LEFT JOIN private.financial_proposals p ON p.financial_agreement_id=g.id AND p.alignment_id=a.id
    LEFT JOIN LATERAL (
      SELECT x.settlement_status,x.settled_at FROM public.get_my_movement_settlement_status(j.id) x
      WHERE receipt.alignment_id IS NULL AND x.movement_completed
    ) legacy ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('number',s.subject_number,'role',s.subject_role,'first_name',m.first_name)
        ORDER BY s.subject_number) AS subjects
      FROM private.post_activation_reveal_subjects(need,caller) s
      JOIN public.members m ON m.id=s.subject_member_id
      WHERE s.alignment_id=a.id
    ) people ON true
    WHERE caller IN (c.offering_id,c.requester_id) AND c.journey_status='completed'
      AND isfinite(j.started_at) AND isfinite(j.completed_at) AND j.started_at<=j.completed_at
      AND ((receipt.alignment_id IS NOT NULL AND p.id IS NOT NULL)
        OR (NOT private.is_financial_alignment(a.id) AND j.end_method='mutual_user_end'
          AND legacy.settlement_status IN ('no_settlement','pending_amount','pending_settlement','settled','failed')));
  END LOOP;
END;
$history$;

REVOKE ALL ON FUNCTION public.get_my_completed_movement_details(uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_completed_movement_details(uuid[]) TO authenticated;

COMMIT;
