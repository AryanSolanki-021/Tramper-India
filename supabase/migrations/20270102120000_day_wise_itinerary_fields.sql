BEGIN;

ALTER TABLE public.itinerary_days
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS highlights text,
  ADD COLUMN IF NOT EXISTS stay text,
  ADD COLUMN IF NOT EXISTS meals text;

CREATE OR REPLACE FUNCTION public.save_admin_package_itinerary_details(
  p_package_id uuid,
  p_itinerary jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_updated_count integer;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save package itineraries.';
  END IF;

  IF p_package_id IS NULL OR p_itinerary IS NULL OR jsonb_typeof(p_itinerary) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package itinerary details must be a JSON array.';
  END IF;

  UPDATE public.itinerary_days AS itinerary_day
  SET
    image_url = NULLIF(BTRIM(COALESCE(day.image_url, '')), ''),
    highlights = NULLIF(BTRIM(COALESCE(day.highlights, '')), ''),
    stay = NULLIF(BTRIM(COALESCE(day.stay, '')), ''),
    meals = NULLIF(BTRIM(COALESCE(day.meals, '')), '')
  FROM jsonb_to_recordset(p_itinerary)
    AS day(day_number integer, image_url text, highlights text, stay text, meals text)
  WHERE itinerary_day.package_id = p_package_id
    AND itinerary_day.day_number = day.day_number;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  IF v_updated_count <> jsonb_array_length(p_itinerary) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package itinerary details do not match the saved itinerary days.';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_itinerary_details(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_itinerary_details(uuid, jsonb)
  TO authenticated;

COMMIT;
