BEGIN;

ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS route text,
  ADD COLUMN IF NOT EXISTS starting_locations text;

CREATE OR REPLACE FUNCTION public.save_admin_package_route_fields(
  p_package_id uuid,
  p_route text DEFAULT NULL,
  p_starting_locations text DEFAULT NULL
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
    route = nullif(btrim(coalesce(p_route, '')), ''),
    starting_locations = nullif(btrim(coalesce(p_starting_locations, '')), ''),
    updated_at = clock_timestamp()
  WHERE id = p_package_id
  RETURNING * INTO v_package;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Package not found.';
  END IF;

  RETURN to_jsonb(v_package);
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_route_fields(uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_route_fields(uuid, text, text)
  TO authenticated;

COMMIT;
