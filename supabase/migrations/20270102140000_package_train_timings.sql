BEGIN;

DO $migration$
DECLARE
  v_data_type text;
BEGIN
  SELECT data_type
  INTO v_data_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'packages'
    AND column_name = 'train_timings';

  IF v_data_type IN ('text', 'character varying') THEN
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'packages'
        AND column_name = 'train_timings_text'
    ) THEN
      RAISE EXCEPTION 'Both public.packages.train_timings and train_timings_text already exist. Review the existing train timing values before applying this migration.';
    END IF;
    ALTER TABLE public.packages RENAME COLUMN train_timings TO train_timings_text;
  ELSIF v_data_type = 'json' THEN
    ALTER TABLE public.packages
      ALTER COLUMN train_timings TYPE jsonb
      USING train_timings::jsonb;
  ELSIF v_data_type IS NOT NULL AND v_data_type <> 'jsonb' THEN
    RAISE EXCEPTION 'public.packages.train_timings has an unexpected type (%). Review it before applying this migration.', v_data_type;
  END IF;
END;
$migration$;

ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS train_timings jsonb,
  ADD COLUMN IF NOT EXISTS train_timings_text text;

CREATE OR REPLACE FUNCTION public.save_admin_package_train_timings(
  p_package_id uuid,
  p_train_timings jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_train_timings jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save package train timings.';
  END IF;

  IF p_train_timings IS NULL OR jsonb_typeof(p_train_timings) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Train timings must be a JSON array.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_train_timings) AS timing(value)
    WHERE jsonb_typeof(timing.value) <> 'object'
      OR EXISTS (
        SELECT 1
        FROM jsonb_each(
          CASE
            WHEN jsonb_typeof(timing.value) = 'object' THEN timing.value
            ELSE '{}'::jsonb
          END
        ) AS field(key, value)
        WHERE field.key IN ('train_no', 'train_name', 'from', 'to', 'departure', 'arrival', 'day')
          AND jsonb_typeof(field.value) NOT IN ('string', 'null')
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Train timing rows contain invalid values.';
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'train_no', NULLIF(BTRIM(COALESCE(timing.value ->> 'train_no', '')), ''),
        'train_name', NULLIF(BTRIM(COALESCE(timing.value ->> 'train_name', '')), ''),
        'from', NULLIF(BTRIM(COALESCE(timing.value ->> 'from', '')), ''),
        'to', NULLIF(BTRIM(COALESCE(timing.value ->> 'to', '')), ''),
        'departure', NULLIF(BTRIM(COALESCE(timing.value ->> 'departure', '')), ''),
        'arrival', NULLIF(BTRIM(COALESCE(timing.value ->> 'arrival', '')), ''),
        'day', NULLIF(BTRIM(COALESCE(timing.value ->> 'day', '')), '')
      )
      ORDER BY timing.ordinality
    ),
    '[]'::jsonb
  )
  INTO v_train_timings
  FROM jsonb_array_elements(p_train_timings) WITH ORDINALITY AS timing(value, ordinality)
  WHERE EXISTS (
    SELECT 1
    FROM (VALUES
      (timing.value ->> 'train_no'),
      (timing.value ->> 'train_name'),
      (timing.value ->> 'from'),
      (timing.value ->> 'to'),
      (timing.value ->> 'departure'),
      (timing.value ->> 'arrival'),
      (timing.value ->> 'day')
    ) AS field(field_value)
    WHERE NULLIF(BTRIM(field.field_value), '') IS NOT NULL
  );

  UPDATE public.packages
  SET
    train_timings = NULLIF(v_train_timings, '[]'::jsonb),
    updated_at = clock_timestamp()
  WHERE id = p_package_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Package not found.';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_train_timings(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_train_timings(uuid, jsonb)
  TO authenticated;

COMMIT;
