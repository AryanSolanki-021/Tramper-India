ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS itinerary_pdf_url text;

DROP FUNCTION IF EXISTS public.save_admin_package_extras(uuid, text, integer, integer, boolean);

CREATE OR REPLACE FUNCTION public.save_admin_package_extras(
  p_package_id uuid,
  p_hotel_options text,
  p_sort_order integer,
  p_featured_order integer,
  p_is_trending boolean,
  p_itinerary_pdf_url text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_package public.packages%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save packages.';
  END IF;

  UPDATE public.packages
  SET
    hotel_options = nullif(btrim(coalesce(p_hotel_options, '')), ''),
    sort_order = coalesce(p_sort_order, 0),
    featured_order = coalesce(p_featured_order, 0),
    is_trending = coalesce(p_is_trending, false),
    itinerary_pdf_url = nullif(btrim(coalesce(p_itinerary_pdf_url, '')), ''),
    updated_at = clock_timestamp()
  WHERE id = p_package_id
  RETURNING * INTO v_package;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Package not found.';
  END IF;

  RETURN to_jsonb(v_package);
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_extras(uuid, text, integer, integer, boolean, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_extras(uuid, text, integer, integer, boolean, text)
  TO authenticated;
