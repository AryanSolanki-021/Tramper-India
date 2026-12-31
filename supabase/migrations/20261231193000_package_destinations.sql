BEGIN;

CREATE TABLE IF NOT EXISTS public.package_destinations (
  package_id uuid NOT NULL REFERENCES public.packages(id) ON DELETE CASCADE,
  destination_id uuid NOT NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (package_id, destination_id)
);

CREATE INDEX IF NOT EXISTS package_destinations_destination_id_idx
  ON public.package_destinations (destination_id, package_id);

-- Backfill existing single-destination package mappings.
INSERT INTO public.package_destinations (package_id, destination_id)
SELECT id, destination_id
FROM public.packages
WHERE destination_id IS NOT NULL
ON CONFLICT (package_id, destination_id) DO NOTHING;

ALTER TABLE public.package_destinations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.package_destinations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.package_destinations TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.package_destinations TO authenticated;

DROP POLICY IF EXISTS package_destinations_public_read ON public.package_destinations;
CREATE POLICY package_destinations_public_read
  ON public.package_destinations
  FOR SELECT
  TO anon, authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.packages AS package
      WHERE package.id = package_destinations.package_id
        AND package.status = 'published'
    )
    AND EXISTS (
      SELECT 1
      FROM public.destinations AS destination
      WHERE destination.id = package_destinations.destination_id
        AND destination.is_published = true
    )
  );

DROP POLICY IF EXISTS package_destinations_admin_read ON public.package_destinations;
CREATE POLICY package_destinations_admin_read
  ON public.package_destinations
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS package_destinations_admin_insert ON public.package_destinations;
CREATE POLICY package_destinations_admin_insert
  ON public.package_destinations
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS package_destinations_admin_update ON public.package_destinations;
CREATE POLICY package_destinations_admin_update
  ON public.package_destinations
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS package_destinations_admin_delete ON public.package_destinations;
CREATE POLICY package_destinations_admin_delete
  ON public.package_destinations
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  );

CREATE OR REPLACE FUNCTION public.save_admin_package_destinations(
  p_package_id uuid,
  p_destination_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_destination_ids uuid[];
  v_missing_count integer;
  v_package public.packages%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save package destinations.';
  END IF;

  SELECT coalesce(array_agg(dedup.destination_id ORDER BY dedup.first_pos), ARRAY[]::uuid[])
  INTO v_destination_ids
  FROM (
    SELECT element AS destination_id, min(ordinality) AS first_pos
    FROM unnest(coalesce(p_destination_ids, ARRAY[]::uuid[])) WITH ORDINALITY AS t(element, ordinality)
    WHERE element IS NOT NULL
    GROUP BY element
  ) AS dedup;

  IF array_length(v_destination_ids, 1) IS NULL OR array_length(v_destination_ids, 1) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Select at least one destination for the package.';
  END IF;

  SELECT count(*) INTO v_missing_count
  FROM unnest(v_destination_ids) AS requested_id
  WHERE NOT EXISTS (
    SELECT 1 FROM public.destinations AS destination WHERE destination.id = requested_id
  );

  IF v_missing_count > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'One or more selected destinations do not exist.';
  END IF;

  SELECT package.* INTO v_package
  FROM public.packages AS package
  WHERE package.id = p_package_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Package not found.';
  END IF;

  DELETE FROM public.package_destinations
  WHERE package_id = p_package_id;

  INSERT INTO public.package_destinations (package_id, destination_id)
  SELECT p_package_id, destination_id
  FROM unnest(v_destination_ids) AS destination_id
  ON CONFLICT (package_id, destination_id) DO NOTHING;

  -- Keep legacy primary destination_id synced to the first selected destination.
  UPDATE public.packages
  SET destination_id = v_destination_ids[1],
      updated_at = greatest(clock_timestamp(), v_package.updated_at + interval '1 microsecond')
  WHERE id = p_package_id
  RETURNING * INTO v_package;

  RETURN jsonb_build_object(
    'destination_ids', to_jsonb(v_destination_ids),
    'package', to_jsonb(v_package)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_destinations(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_destinations(uuid, uuid[])
  TO authenticated;

COMMIT;
