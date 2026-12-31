-- CAP-FOUR-001. Unnumbered review draft, ordered after the reviewed 0099
-- baseline. Reserve an executable version and reconcile overlapping work first.
BEGIN;

CREATE FUNCTION private.assert_belt_offered_passenger_places(p_places integer)
RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = ''
AS $limit$
BEGIN
  IF p_places IS NULL OR p_places NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'BELT requires one to four offered passenger places';
  END IF;
END;
$limit$;
REVOKE ALL ON FUNCTION private.assert_belt_offered_passenger_places(integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- Guard writes of offered seats while allowing status-only lifecycle changes
-- on historical rows. Capacity history is preserved as stored.
CREATE FUNCTION private.guard_movement_offer_passenger_places()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $guard$
BEGIN
  PERFORM private.assert_belt_offered_passenger_places(NEW.seats_offered);
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION private.guard_movement_offer_passenger_places()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER enforce_movement_offer_passenger_places
BEFORE INSERT OR UPDATE OF seats_offered ON public.movement_offers
FOR EACH ROW EXECUTE FUNCTION private.guard_movement_offer_passenger_places();

CREATE OR REPLACE FUNCTION private.protect_offering_movement_availability()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability history cannot be deleted';
  END IF;
  IF TG_OP='INSERT' THEN
    PERFORM private.assert_belt_offered_passenger_places(NEW.total_places);
    IF NEW.status<>'open' OR NEW.remaining_places<>NEW.total_places
      OR NOT isfinite(NEW.created_at) OR NEW.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability must start open with its declared capacity';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW)-'status'-'remaining_places'-'updated_at') IS DISTINCT FROM
     (to_jsonb(OLD)-'status'-'remaining_places'-'updated_at') THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability bindings and total capacity are immutable';
  END IF;
  IF OLD.status<>'open' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Terminal availability cannot reopen or change';
  END IF;
  -- Reserve only against a compliant parent. Status-only closure is unaffected.
  IF NEW.remaining_places<OLD.remaining_places THEN
    PERFORM private.assert_belt_offered_passenger_places(OLD.total_places);
  END IF;
  IF NEW.remaining_places>OLD.remaining_places
    OR (NEW.remaining_places<>OLD.remaining_places AND NEW.status NOT IN ('open','full')) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability capacity transition is invalid';
  END IF;
  IF OLD.status='open' AND NEW.status='unavailable' AND (
    NEW.remaining_places<>OLD.remaining_places OR NOT EXISTS(
     SELECT 1 FROM private.offering_movement_roster_freezes f WHERE f.availability_id=OLD.id
    )) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Availability closure requires exact roster freeze';
  END IF;
  IF NEW.status='expired' AND OLD.expires_at>clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability expiry has not elapsed';
  END IF;
  IF NEW IS DISTINCT FROM OLD THEN NEW.updated_at := clock_timestamp(); END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.assert_offering_movement_availability(p_availability_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $assert$
DECLARE
  a private.offering_movement_availability%ROWTYPE;
  i private.offering_movement_intents%ROWTYPE;
  e private.offering_route_evidence%ROWTYPE;
  v_capacity integer;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='25000', MESSAGE='Availability validation requires READ COMMITTED';
  END IF;
  SELECT x.* INTO STRICT a FROM private.offering_movement_availability x WHERE x.id=p_availability_id;
  SELECT x.* INTO STRICT i FROM private.offering_movement_intents x
    WHERE x.id=a.offering_movement_intent_id FOR UPDATE;
  PERFORM private.assert_offering_movement_intent(i.id);
  SELECT x.* INTO STRICT e FROM private.offering_route_evidence x WHERE x.id=a.route_evidence_id FOR UPDATE;
  PERFORM private.assert_offering_route_evidence(e.id);
  SELECT x.* INTO STRICT a FROM private.offering_movement_availability x WHERE x.id=p_availability_id FOR UPDATE;
  PERFORM private.assert_belt_offered_passenger_places(a.total_places);
  IF a.offering_member_id IS DISTINCT FROM i.offering_member_id
    OR e.offering_movement_intent_id IS DISTINCT FROM i.id
    OR e.offering_member_id IS DISTINCT FROM a.offering_member_id
    OR e.version IS DISTINCT FROM a.route_evidence_version THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability trusted movement binding does not match';
  END IF;
  SELECT v.seat_capacity INTO STRICT v_capacity FROM public.vehicles v WHERE v.id=a.vehicle_id FOR SHARE;
  PERFORM 1 FROM public.member_vehicle_access mva
    WHERE mva.vehicle_id=a.vehicle_id AND mva.member_id=a.offering_member_id AND mva.active FOR SHARE;
  IF NOT FOUND OR a.total_places>v_capacity THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability requires active vehicle access and sufficient capacity';
  END IF;
  -- Stop discovery at earliest declared departure; there is no independent
  -- departure event in this foundation and no inference from GPS.
  IF EXISTS(SELECT 1 FROM private.offering_movement_roster_freezes f WHERE f.availability_id=a.id)
    OR a.status<>'open' OR a.remaining_places<1 OR a.expires_at<=clock_timestamp()
    OR i.earliest_departure_at<=clock_timestamp()
    OR a.expires_at>LEAST(i.earliest_departure_at,i.expires_at,e.expires_at) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability is not open and eligible';
  END IF;
END;
$assert$;

CREATE OR REPLACE FUNCTION public.open_offering_movement_availability(
  p_request_id uuid,
  p_offering_movement_intent_id uuid,
  p_vehicle_id uuid,
  p_total_places integer
)
RETURNS TABLE (availability_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $open$
DECLARE
  v_member_id uuid := auth.uid();
  i private.offering_movement_intents%ROWTYPE;
  e private.offering_route_evidence%ROWTYPE;
  a private.offering_movement_availability%ROWTYPE;
  v_id uuid;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION USING ERRCODE='25000', MESSAGE='Availability opening requires READ COMMITTED';
  END IF;
  IF v_member_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.members m WHERE m.id=v_member_id) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Authenticated member required';
  END IF;
  IF p_request_id IS NULL OR p_offering_movement_intent_id IS NULL OR p_vehicle_id IS NULL
    THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability request, intent and vehicle are required';
  END IF;
  PERFORM private.assert_belt_offered_passenger_places(p_total_places);
  -- Serialize this member/request pair even when conflicting retries name
  -- different intents. Hash collisions only serialize unrelated requests.
  PERFORM pg_advisory_xact_lock(hashtextextended('availability:'||v_member_id::text||':'||p_request_id::text,0));
  SELECT x.* INTO i FROM private.offering_movement_intents x
    WHERE x.id=p_offering_movement_intent_id AND x.offering_member_id=v_member_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Own offering movement intent required';
  END IF;
  SELECT x.* INTO a FROM private.offering_movement_availability x
    WHERE x.offering_member_id=v_member_id AND x.request_id=p_request_id;
  IF FOUND THEN
    IF a.offering_movement_intent_id IS DISTINCT FROM i.id
      OR a.vehicle_id IS DISTINCT FROM p_vehicle_id OR a.total_places IS DISTINCT FROM p_total_places THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Availability request replay does not match';
    END IF;
    -- An old request never rebinds to a newer route or resets capacity.
    PERFORM private.assert_offering_movement_availability(a.id);
    RETURN QUERY SELECT a.id;
    RETURN;
  END IF;
  PERFORM private.assert_offering_movement_intent(i.id);
  SELECT x.* INTO e FROM private.offering_route_evidence x
    WHERE x.offering_movement_intent_id=i.id AND x.offering_member_id=v_member_id AND x.status='current' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Current trusted route for own intent required';
  END IF;
  PERFORM private.assert_offering_route_evidence(e.id);
  IF EXISTS(SELECT 1 FROM private.offering_movement_availability x WHERE x.offering_movement_intent_id=i.id) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Intent already has an availability lifetime';
  END IF;
  INSERT INTO private.offering_movement_availability(
    request_id,offering_movement_intent_id,offering_member_id,route_evidence_id,route_evidence_version,
    vehicle_id,total_places,remaining_places,expires_at
  ) VALUES (
    p_request_id,i.id,v_member_id,e.id,e.version,p_vehicle_id,p_total_places,p_total_places,
    LEAST(i.earliest_departure_at,i.expires_at,e.expires_at)
  ) RETURNING id INTO v_id;
  -- The immediate INSERT assertion locks/checks vehicle access and capacity,
  -- and revalidates every trusted binding before this RPC can return success.
  RETURN QUERY SELECT v_id;
END;
$open$;

CREATE OR REPLACE FUNCTION private.assert_movement_offer_availability_binding(p_offer_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $assert$
DECLARE
  b private.movement_offer_availability_bindings%ROWTYPE;
  rb private.movement_offer_route_match_bindings%ROWTYPE;
  a private.offering_movement_availability%ROWTYPE;
  e private.trusted_route_match_evidence%ROWTYPE;
  o public.movement_offers%ROWTYPE;
  n public.movement_needs%ROWTYPE;
BEGIN
  SELECT x.* INTO STRICT b FROM private.movement_offer_availability_bindings x WHERE x.movement_offer_id=p_offer_id;
  SELECT x.* INTO STRICT n FROM public.movement_needs x WHERE x.id=b.movement_need_id FOR UPDATE;
  SELECT x.* INTO STRICT o FROM public.movement_offers x WHERE x.id=p_offer_id FOR UPDATE;
  PERFORM private.assert_belt_offered_passenger_places(o.seats_offered);
  PERFORM private.lock_offer_availability_intent(n.id,b.offering_movement_intent_id);
  PERFORM private.assert_movement_offer_route_match_binding(o.id);
  SELECT x.* INTO STRICT rb FROM private.movement_offer_route_match_bindings x WHERE x.movement_offer_id=o.id;
  SELECT x.* INTO STRICT e FROM private.trusted_route_match_evidence x WHERE x.id=rb.route_match_evidence_id;
  SELECT x.* INTO STRICT a FROM private.offering_movement_availability x WHERE x.id=b.availability_id;
  IF o.movement_need_id IS DISTINCT FROM n.id
    OR o.offering_member_id IS DISTINCT FROM b.offering_member_id
    OR rb.offering_movement_intent_id IS DISTINCT FROM b.offering_movement_intent_id
    OR a.offering_movement_intent_id IS DISTINCT FROM b.offering_movement_intent_id
    OR a.offering_member_id IS DISTINCT FROM b.offering_member_id
    OR a.vehicle_id IS DISTINCT FROM o.vehicle_id
    OR a.route_evidence_id IS DISTINCT FROM e.route_evidence_id
    OR a.route_evidence_version IS DISTINCT FROM e.route_evidence_version THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Movement offer availability binding does not match';
  END IF;
  -- 0044 locks exact route -> availability FOR UPDATE -> vehicle/access,
  -- revalidating live route, intent, lifecycle, expiry and access eligibility.
  PERFORM private.assert_offering_movement_availability(a.id);
  SELECT x.* INTO STRICT a FROM private.offering_movement_availability x WHERE x.id=b.availability_id;
  IF o.status<>'pending' OR n.status<>'discoverable'
    OR o.seats_offered<n.people_count OR o.seats_offered>a.total_places
    OR a.remaining_places<n.people_count THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Insufficient eligible availability for the complete requester group';
  END IF;
END;
$assert$;

CREATE OR REPLACE FUNCTION private.guard_new_roster_admission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $admission$
DECLARE b private.movement_offer_availability_bindings%ROWTYPE; offer_id uuid; actor uuid;
BEGIN
 IF TG_TABLE_NAME='journeys' THEN
  IF NEW.start_requested_at IS NULL AND (TG_OP='INSERT' OR OLD.start_requested_at IS NULL) THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.start_requested_at IS NOT DISTINCT FROM OLD.start_requested_at THEN RETURN NEW; END IF;
  -- Funded row guards already require the exact actor-owned immutable request
  -- receipt. Preserve their existing authority and error contract unchanged.
  IF private.is_financial_alignment(NEW.alignment_id) THEN RETURN NEW; END IF;
  SELECT x.* INTO b FROM private.movement_offer_availability_bindings x
   JOIN public.alignments a ON a.movement_offer_id=x.movement_offer_id WHERE a.id=NEW.alignment_id;
  IF NOT FOUND THEN RETURN NEW; END IF; -- no fabricated provenance for old unbound legacy
  SELECT a.offering_member_id INTO STRICT actor FROM public.alignments a WHERE a.id=NEW.alignment_id;
  IF auth.uid() IS DISTINCT FROM actor THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Exact offerer required'; END IF;
  IF (TG_OP='UPDATE' AND OLD.start_requested_at IS NOT NULL) OR NEW.start_requested_at IS NULL
   OR NOT isfinite(NEW.start_requested_at) OR NEW.status<>'not_started' OR NEW.started_at IS NOT NULL
   OR NOT EXISTS(SELECT 1 FROM public.alignments a WHERE a.id=NEW.alignment_id AND a.status='activated') THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Exact pre-start roster graph required'; END IF;
  PERFORM private.lock_start_roster_parent(NEW.alignment_id);
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='movement_offers' THEN
  IF NEW.status<>'accepted' OR OLD.status='accepted' THEN RETURN NEW; END IF;
  offer_id:=NEW.id;
  PERFORM private.assert_belt_offered_passenger_places(NEW.seats_offered);
 ELSE
  offer_id:=NEW.movement_offer_id;
  PERFORM private.assert_belt_offered_passenger_places(o.seats_offered)
    FROM public.movement_offers o WHERE o.id=offer_id;
 END IF;
 SELECT x.* INTO b FROM private.movement_offer_availability_bindings x WHERE x.movement_offer_id=offer_id;
 IF FOUND THEN
  PERFORM private.lock_offer_availability_intent(b.movement_need_id,b.offering_movement_intent_id);
  PERFORM private.assert_belt_offered_passenger_places(av.total_places)
    FROM private.offering_movement_availability av WHERE av.id=b.availability_id;
  -- Acceptance may already have consumed the last place. Only the freeze cut
  -- is checked here; existing acceptance assertions retain capacity authority.
  IF EXISTS(SELECT 1 FROM private.offering_movement_roster_freezes WHERE availability_id=b.availability_id) THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Availability is not open and eligible'; END IF;
 END IF;
 RETURN NEW;
END;
$admission$;

CREATE OR REPLACE FUNCTION private.lock_start_roster_parent(p_alignment_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $parent$
DECLARE b private.movement_offer_availability_bindings%ROWTYPE; av private.offering_movement_availability%ROWTYPE;
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION USING ERRCODE='25000',MESSAGE='Roster freeze requires READ COMMITTED'; END IF;
 -- Apply the offer cap to bound and unbound historical alignments approaching a new start.
 PERFORM private.assert_belt_offered_passenger_places(o.seats_offered)
   FROM public.alignments a JOIN public.movement_offers o ON o.id=a.movement_offer_id
   WHERE a.id=p_alignment_id;
 SELECT x.* INTO b FROM private.movement_offer_availability_bindings x
 JOIN public.alignments a ON a.movement_offer_id=x.movement_offer_id WHERE a.id=p_alignment_id;
 IF NOT FOUND THEN RETURN NULL; END IF; -- genuinely unbound historical legacy
 SELECT x.* INTO STRICT av FROM private.offering_movement_availability x WHERE x.id=b.availability_id;
 PERFORM 1 FROM private.offering_movement_intents i WHERE i.id=av.offering_movement_intent_id FOR UPDATE;
 PERFORM 1 FROM private.offering_route_evidence r WHERE r.id=av.route_evidence_id FOR UPDATE;
 SELECT x.* INTO STRICT av FROM private.offering_movement_availability x WHERE x.id=b.availability_id FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM public.alignments a JOIN public.movement_offers o ON o.id=a.movement_offer_id
  WHERE a.id=p_alignment_id AND o.id=b.movement_offer_id AND o.status='accepted'
   AND a.movement_need_id=b.movement_need_id AND o.movement_need_id=b.movement_need_id
   AND a.offering_member_id=b.offering_member_id AND o.offering_member_id=b.offering_member_id
   AND av.offering_member_id=b.offering_member_id AND av.offering_movement_intent_id=b.offering_movement_intent_id
   AND av.vehicle_id=o.vehicle_id) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Exact accepted roster parent required'; END IF;
 PERFORM private.assert_belt_offered_passenger_places(av.total_places);
 RETURN av.id;
END;
$parent$;

CREATE OR REPLACE FUNCTION public.discover_offering_movement_availability(p_limit integer DEFAULT 20)
RETURNS TABLE (
  availability_id uuid,
  origin_area text,
  destination_area text,
  earliest_departure_at timestamptz,
  latest_departure_at timestamptz,
  remaining_places integer,
  make text,
  model text,
  year integer,
  color text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $discover$
DECLARE
  v_member_id uuid := auth.uid();
BEGIN
  IF v_member_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.members m WHERE m.id=v_member_id) THEN
    RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='Authenticated member required';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Discovery limit must be between 1 and 50';
  END IF;
  -- Discovery is a bounded snapshot, never a capacity reservation. Immutable
  -- bindings/shapes are validated at insertion; all mutable eligibility and
  -- expiry facts are filtered again here. Sensitive use must call the locking
  -- private assertion, rather than trusting this earlier discovery result.
  RETURN QUERY
  SELECT a.id,od.discovery_area_label,dd.discovery_area_label,
    i.earliest_departure_at,i.latest_departure_at,a.remaining_places,v.make,v.model,v.year,v.color
  FROM private.offering_movement_availability a
  JOIN private.offering_movement_intents i
    ON i.id=a.offering_movement_intent_id AND i.offering_member_id=a.offering_member_id
  JOIN private.offering_route_evidence e
    ON e.id=a.route_evidence_id AND e.version=a.route_evidence_version
    AND e.offering_movement_intent_id=i.id AND e.offering_member_id=a.offering_member_id
  JOIN private.offering_movement_intent_locations oi
    ON oi.intent_id=i.id AND oi.role='origin' AND oi.location_reference_id=e.origin_location_reference_id
  JOIN private.offering_movement_intent_locations di
    ON di.intent_id=i.id AND di.role='destination' AND di.location_reference_id=e.destination_location_reference_id
  JOIN private.movement_location_references ol ON ol.id=oi.location_reference_id
  JOIN private.movement_location_references dl ON dl.id=di.location_reference_id
  JOIN private.trusted_location_discovery_areas od ON od.resolved_location_reference_id=ol.id
  JOIN private.trusted_location_discovery_areas dd ON dd.resolved_location_reference_id=dl.id
  JOIN public.vehicles v ON v.id=a.vehicle_id
  JOIN public.member_vehicle_access mva
    ON mva.vehicle_id=v.id AND mva.member_id=a.offering_member_id AND mva.active
  WHERE a.offering_member_id<>v_member_id AND a.status='open' AND a.remaining_places>0
    AND a.total_places BETWEEN 1 AND 4 -- CAP-FOUR-001; never advertise incompatible legacy rows.
    AND a.total_places<=v.seat_capacity AND a.expires_at>clock_timestamp()
    AND i.status='current' AND i.earliest_departure_at>clock_timestamp()
    AND (i.expires_at IS NULL OR i.expires_at>clock_timestamp())
    AND e.status='current' AND (e.expires_at IS NULL OR e.expires_at>clock_timestamp())
    AND ol.owner_member_id=a.offering_member_id AND dl.owner_member_id=a.offering_member_id
    AND ol.source_kind='provider_resolved' AND dl.source_kind='provider_resolved'
    AND ol.resolution_status='resolved' AND dl.resolution_status='resolved'
    AND (ol.expires_at IS NULL OR ol.expires_at>clock_timestamp())
    AND (dl.expires_at IS NULL OR dl.expires_at>clock_timestamp())
  ORDER BY i.earliest_departure_at,a.created_at,a.id
  LIMIT p_limit;
END;
$discover$;

COMMIT;
