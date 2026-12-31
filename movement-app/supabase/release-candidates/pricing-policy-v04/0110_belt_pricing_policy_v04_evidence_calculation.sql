BEGIN;

-- WE DO NOT CREATE JOURNEYS. Calculation alone confers no publication authority.
CREATE FUNCTION private.calculate_belt_pricing_v04_seat_price_for_evidence(
  p_pricing_geography_evidence_id uuid,
  p_expected_pricing_geography_evidence_version integer
)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $pricing$
DECLARE
  evidence private.pricing_geography_evidence%ROWTYPE;
  seat_price_minor bigint;
BEGIN
  IF p_pricing_geography_evidence_id IS NULL
    OR p_expected_pricing_geography_evidence_version IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22004', MESSAGE = 'Complete pricing geography selectors required';
  END IF;
  IF p_expected_pricing_geography_evidence_version < 1 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Invalid pricing geography evidence version';
  END IF;

  -- Only inspect the immutable selector before the canonical lock chain.
  PERFORM 1 FROM private.pricing_geography_evidence AS e
  WHERE e.id = p_pricing_geography_evidence_id
    AND e.version = p_expected_pricing_geography_evidence_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Exact pricing geography evidence unavailable';
  END IF;

  -- 0059 delegates to the effective 0082 context and retains the evidence
  -- SHARE lock after checking its dependencies, lifecycle, and event payload.
  PERFORM private.assert_pricing_geography_evidence(p_pricing_geography_evidence_id);
  SELECT e.* INTO STRICT evidence FROM private.pricing_geography_evidence AS e
  WHERE e.id = p_pricing_geography_evidence_id
    AND e.version = p_expected_pricing_geography_evidence_version;

  IF evidence.pricing_range_supported IS DISTINCT FROM true
    OR evidence.pricing_corridor_distance_meters < 1
    OR evidence.pricing_corridor_distance_meters > 100000 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unsupported pricing corridor distance';
  END IF;

  seat_price_minor := private.calculate_belt_pricing_v04_seat_price(
    evidence.pricing_corridor_distance_meters::numeric, evidence.geographic_events);
  IF evidence.expires_at <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Pricing geography evidence expired during calculation';
  END IF;
  RETURN seat_price_minor;
END;
$pricing$;

REVOKE EXECUTE ON FUNCTION private.calculate_belt_pricing_v04_seat_price_for_evidence(uuid, integer)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
