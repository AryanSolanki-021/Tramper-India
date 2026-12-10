-- TRAMPER India: administrator-managed Gallery media (reviewed).
-- For FIRST INSTALLATION ONLY; inspect existing schema before applying.
-- Cloudinary asset_id is a 32-character hexadecimal identifier (distinct from public_id).
-- Corresponding frontend / Edge Function must use Cloudinary response.asset_id.
BEGIN;

DO $preflight$
DECLARE
  v_missing_columns text;
BEGIN
  IF to_regclass('public.gallery_images') IS NOT NULL THEN
    RAISE EXCEPTION 'public.gallery_images already exists. Inspect its schema and policies before adapting this migration.';
  END IF;

  IF to_regclass('public.admin_users') IS NULL OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'admin_users' AND column_name = 'user_id'
  ) THEN
    RAISE EXCEPTION 'Expected public.admin_users(user_id) was not found.';
  END IF;

  IF to_regclass('public.destinations') IS NULL THEN
    RAISE EXCEPTION 'Required public.destinations table was not found.';
  END IF;

  SELECT string_agg(required.column_name, ', ' ORDER BY required.column_name)
  INTO v_missing_columns
  FROM unnest(ARRAY['id', 'is_published']) AS required(column_name)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns AS actual
    WHERE actual.table_schema = 'public'
      AND actual.table_name = 'destinations'
      AND actual.column_name = required.column_name
  );

  IF v_missing_columns IS NOT NULL THEN
    RAISE EXCEPTION 'public.destinations is missing required columns: %.', v_missing_columns;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'destinations'
      AND column_name = 'id' AND data_type = 'uuid'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'destinations'
      AND column_name = 'is_published' AND data_type = 'boolean'
  ) THEN
    RAISE EXCEPTION 'public.destinations.id must be uuid and is_published must be boolean.';
  END IF;

  IF to_regclass('public.gallery_image_rate_limits') IS NOT NULL THEN
    RAISE EXCEPTION 'public.gallery_image_rate_limits already exists. Inspect it before adapting this migration.';
  END IF;
END
$preflight$;

CREATE TABLE public.gallery_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cloudinary_public_id text NOT NULL UNIQUE
    CHECK (
      cloudinary_public_id ~
      '^(gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tramper-india/gallery/gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
    ),
  -- Cloudinary's upload response uses asset_id (not upload_id).
  cloudinary_asset_id text NOT NULL UNIQUE
    CHECK (cloudinary_asset_id ~ '^[0-9a-f]{32}$'),
  secure_url text NOT NULL
    CHECK (secure_url ~ '^https://res\.cloudinary\.com/[^/]+/image/upload/[^[:space:]]+$'),
  title text NOT NULL DEFAULT ''
    CHECK (title = btrim(title) AND length(title) <= 120),
  caption text NOT NULL DEFAULT ''
    CHECK (caption = btrim(caption) AND length(caption) <= 500),
  alt_text text NOT NULL
    CHECK (alt_text = btrim(alt_text) AND length(alt_text) BETWEEN 1 AND 250),
  destination_id uuid REFERENCES public.destinations(id) ON DELETE RESTRICT,
  is_published boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE INDEX gallery_images_public_order_idx
  ON public.gallery_images (sort_order, created_at, id)
  WHERE is_published = true;

CREATE INDEX gallery_images_destination_idx
  ON public.gallery_images (destination_id)
  WHERE destination_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.set_gallery_images_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
BEGIN
  NEW.updated_at := now();
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_gallery_images_updated_at()
FROM PUBLIC, anon, authenticated;

CREATE TRIGGER gallery_images_updated_at
BEFORE INSERT OR UPDATE ON public.gallery_images
FOR EACH ROW EXECUTE FUNCTION public.set_gallery_images_updated_at();

ALTER TABLE public.gallery_images ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public can read published Gallery images"
ON public.gallery_images FOR SELECT
TO anon, authenticated
USING (
  is_published = true
  AND (
    destination_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM public.destinations AS destination
      WHERE destination.id = gallery_images.destination_id
        AND destination.is_published = true
    )
  )
);

CREATE POLICY "Administrators can read all Gallery images"
ON public.gallery_images FOR SELECT
TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.admin_users AS admin
  WHERE admin.user_id = (SELECT auth.uid())
));

CREATE POLICY "Administrators can insert Gallery images"
ON public.gallery_images FOR INSERT
TO authenticated
WITH CHECK (
  updated_by = (SELECT auth.uid())
  AND EXISTS (
    SELECT 1 FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
);

CREATE POLICY "Administrators can update Gallery images"
ON public.gallery_images FOR UPDATE
TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.admin_users AS admin
  WHERE admin.user_id = (SELECT auth.uid())
))
WITH CHECK (
  updated_by = (SELECT auth.uid())
  AND EXISTS (
    SELECT 1 FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
);

CREATE POLICY "Administrators can delete Gallery images"
ON public.gallery_images FOR DELETE
TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.admin_users AS admin
  WHERE admin.user_id = (SELECT auth.uid())
));

REVOKE ALL ON public.gallery_images FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  cloudinary_public_id,
  secure_url,
  title,
  caption,
  alt_text,
  destination_id,
  is_published,
  sort_order,
  created_at,
  updated_at
) ON public.gallery_images TO anon, authenticated;
GRANT SELECT (cloudinary_asset_id)
ON public.gallery_images TO authenticated;
GRANT INSERT (
  cloudinary_public_id,
  cloudinary_asset_id,
  secure_url,
  title,
  caption,
  alt_text,
  destination_id,
  is_published,
  sort_order
) ON public.gallery_images TO authenticated;
GRANT UPDATE (
  title,
  caption,
  alt_text,
  destination_id,
  is_published,
  sort_order
) ON public.gallery_images TO authenticated;
GRANT DELETE ON public.gallery_images TO authenticated;

CREATE TABLE public.gallery_image_rate_limits (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('sign', 'verify', 'delete')),
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count BETWEEN 1 AND 30),
  PRIMARY KEY (user_id, operation)
);

ALTER TABLE public.gallery_image_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gallery_image_rate_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consume_gallery_image_rate_limit(p_operation text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_limit integer;
  v_count integer;
BEGIN
  IF p_operation IS NULL OR p_operation NOT IN ('sign', 'verify', 'delete') THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'Unsupported Gallery image rate-limit operation.';
  END IF;

  IF v_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin
    WHERE admin.user_id = v_user_id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'Only authorized administrators can request Gallery image operations.';
  END IF;

  v_limit := CASE WHEN p_operation = 'delete' THEN 10 ELSE 30 END;

  INSERT INTO public.gallery_image_rate_limits AS limits
    (user_id, operation, window_started_at, request_count)
  VALUES (v_user_id, p_operation, v_now, 1)
  ON CONFLICT (user_id, operation) DO UPDATE
    SET window_started_at = CASE
          WHEN limits.window_started_at <= v_now - interval '1 hour' THEN v_now
          ELSE limits.window_started_at
        END,
        request_count = CASE
          WHEN limits.window_started_at <= v_now - interval '1 hour' THEN 1
          ELSE limits.request_count + 1
        END
    WHERE limits.window_started_at <= v_now - interval '1 hour'
       OR limits.request_count < v_limit
  RETURNING request_count INTO v_count;

  RETURN v_count IS NOT NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.consume_gallery_image_rate_limit(text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_gallery_image_rate_limit(text)
TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
