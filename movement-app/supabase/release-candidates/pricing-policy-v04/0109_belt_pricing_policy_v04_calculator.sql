BEGIN;

-- WE DO NOT CREATE JOURNEYS. Return the value of one occupied seat.
CREATE FUNCTION private.calculate_belt_pricing_v04_seat_price(
  p_distance_meters numeric,
  p_events jsonb
)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $pricing$
DECLARE
  distance_meters bigint;
  span bigint;
  base_numerator bigint;
  event_kobo bigint;
  total_numerator bigint;
BEGIN
  IF p_distance_meters IS NULL
    OR p_distance_meters < 1 OR p_distance_meters > 100000
    OR p_distance_meters <> pg_catalog.trunc(p_distance_meters) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unsupported pricing corridor distance';
  END IF;
  distance_meters := p_distance_meters::bigint;

  -- Validate every event before reading the first three monetary positions.
  PERFORM private.assert_pricing_geography_events(p_events, distance_meters);

  WITH anchors(meters, kobo) AS (
    VALUES (0, 50000), (2000, 50000), (3000, 60000), (5000, 80000),
           (7000, 90000), (10000, 100000), (12000, 110000), (15000, 125000),
           (20000, 190000), (25000, 230000), (30000, 260000),
           (50000, 420000), (75000, 570000), (100000, 680000)
  ), segments AS (
    SELECT meters, kobo,
           pg_catalog.lead(meters) OVER by_distance AS upper_meters,
           pg_catalog.lead(kobo) OVER by_distance AS upper_kobo
    FROM anchors
    WINDOW by_distance AS (ORDER BY meters)
  )
  SELECT upper_meters - meters,
         kobo::bigint * (upper_meters - meters)
         + (distance_meters - meters) * (upper_kobo - kobo)
    INTO STRICT span, base_numerator
  FROM segments
  WHERE distance_meters > meters AND distance_meters <= upper_meters;

  SELECT COALESCE(pg_catalog.sum(
           CASE p_events -> event_index ->> 'event_type'
             WHEN 'core_stage_entry' THEN 45000
             WHEN 'major_transport_transition' THEN 85000
           END / weight_divisor), 0)
    INTO event_kobo
  FROM (VALUES (0, 1), (1, 2), (2, 4)) AS weights(event_index, weight_divisor);

  -- Event values divide exactly by each weight divisor. The total is at
  -- most 828750 * 25000 before rounding, so bigint intermediates fit.
  total_numerator := base_numerator + event_kobo * span;
  RETURN GREATEST(50000::bigint, ((total_numerator + 2500 * span) / (5000 * span)) * 5000);
END;
$pricing$;

REVOKE EXECUTE ON FUNCTION private.calculate_belt_pricing_v04_seat_price(numeric, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
