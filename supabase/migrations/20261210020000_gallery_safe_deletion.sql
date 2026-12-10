-- Recoverable Gallery deletion. Review and apply manually after confirming
-- the Gallery, package, package-image, and hero-media schemas.
BEGIN;

DO $preflight$
DECLARE
  v_missing_columns text;
BEGIN
  IF to_regclass('public.gallery_images') IS NULL
    OR to_regclass('public.packages') IS NULL
    OR to_regclass('public.package_images') IS NULL
    OR to_regclass('public.site_hero_media') IS NULL
    OR to_regclass('public.admin_users') IS NULL THEN
    RAISE EXCEPTION 'Required Gallery, package, package_images, site_hero_media, or admin_users table is missing.';
  END IF;

  SELECT string_agg(required.table_name || '.' || required.column_name, ', ' ORDER BY required.table_name, required.column_name)
  INTO v_missing_columns
  FROM (VALUES
    ('gallery_images', 'id'),
    ('gallery_images', 'cloudinary_public_id'),
    ('gallery_images', 'cloudinary_asset_id'),
    ('gallery_images', 'secure_url'),
    ('gallery_images', 'is_published'),
    ('packages', 'cover_image_url'),
    ('packages', 'gallery_image_urls'),
    ('package_images', 'cloudinary_public_id'),
    ('package_images', 'secure_url'),
    ('site_hero_media', 'video_cloudinary_public_id'),
    ('site_hero_media', 'video_secure_url'),
    ('site_hero_media', 'poster_cloudinary_public_id'),
    ('site_hero_media', 'poster_secure_url')
  ) AS required(table_name, column_name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns AS actual
    WHERE actual.table_schema = 'public'
      AND actual.table_name = required.table_name
      AND actual.column_name = required.column_name
  );

  IF v_missing_columns IS NOT NULL THEN
    RAISE EXCEPTION 'Required columns are missing: %.', v_missing_columns;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'gallery_images'
      AND column_name IN ('deletion_status', 'deletion_requested_at', 'deletion_requested_by', 'cleanup_error')
  ) OR to_regclass('public.gallery_image_cleanup_jobs') IS NOT NULL THEN
    RAISE EXCEPTION 'Gallery cleanup schema already exists. Inspect it before applying this migration.';
  END IF;
END
$preflight$;

ALTER TABLE public.gallery_images
  ADD COLUMN deletion_status text NOT NULL DEFAULT 'active'
    CHECK (deletion_status IN ('active', 'pending_delete', 'cleanup_failed')),
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN deletion_requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN cleanup_error text
    CHECK (cleanup_error IS NULL OR length(cleanup_error) <= 500),
  ADD CONSTRAINT gallery_images_deletion_must_be_unpublished
    CHECK (deletion_status = 'active' OR is_published = false);

CREATE TABLE public.gallery_image_cleanup_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Kept after Gallery row deletion to make retries and duplicate requests idempotent.
  gallery_image_id uuid,
  upload_id uuid,
  owner_user_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  cloudinary_public_id text NOT NULL UNIQUE,
  cloudinary_asset_id text NOT NULL UNIQUE
    CHECK (cloudinary_asset_id ~ '^[0-9a-f]{32}$'),
  secure_url text NOT NULL
    CHECK (secure_url ~ '^https://res\.cloudinary\.com/[^/]+/image/upload/[^[:space:]]+$'),
  cleanup_status text NOT NULL
    CHECK (cleanup_status IN ('pending_delete', 'cleanup_failed', 'complete')),
  cleanup_error text
    CHECK (cleanup_error IS NULL OR length(cleanup_error) <= 500),
  cleanup_claim_token uuid,
  cleanup_lease_expires_at timestamptz,
  requested_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  completion_confirmation text
    CHECK (completion_confirmation IS NULL OR completion_confirmation IN ('lookup_not_found', 'destroy_not_found', 'destroy_ok')),
  CONSTRAINT gallery_image_cleanup_job_status_timestamp
    CHECK ((cleanup_status = 'complete') = (completed_at IS NOT NULL)),
  CONSTRAINT gallery_image_cleanup_job_completion_confirmation
    CHECK ((cleanup_status = 'complete') = (completion_confirmation IS NOT NULL)),
  CONSTRAINT gallery_image_cleanup_job_lease_pair
    CHECK ((cleanup_claim_token IS NULL) = (cleanup_lease_expires_at IS NULL)),
  CONSTRAINT gallery_image_cleanup_job_origin
    CHECK (
      (gallery_image_id IS NULL AND upload_id IS NOT NULL AND owner_user_id IS NOT NULL)
      OR (gallery_image_id IS NOT NULL AND upload_id IS NULL AND owner_user_id IS NULL)
    )
);

CREATE INDEX gallery_image_cleanup_jobs_gallery_id_idx
  ON public.gallery_image_cleanup_jobs (gallery_image_id)
  WHERE gallery_image_id IS NOT NULL;

ALTER TABLE public.gallery_image_cleanup_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gallery_image_cleanup_jobs FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.lock_gallery_image_references(
  p_public_ids text[],
  p_asset_ids text[],
  p_secure_urls text[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_lock_key text;
BEGIN
  FOR v_lock_key IN
    SELECT DISTINCT locks.lock_key
    FROM (
      SELECT 'public:' || value AS lock_key
      FROM unnest(coalesce(p_public_ids, ARRAY[]::text[])) AS value
      WHERE value IS NOT NULL
      UNION ALL
      SELECT 'asset:' || value AS lock_key
      FROM unnest(coalesce(p_asset_ids, ARRAY[]::text[])) AS value
      WHERE value IS NOT NULL
      UNION ALL
      SELECT 'url:' || value AS lock_key
      FROM unnest(coalesce(p_secure_urls, ARRAY[]::text[])) AS value
      WHERE value IS NOT NULL
    ) AS locks
    ORDER BY locks.lock_key
  LOOP
    PERFORM pg_advisory_xact_lock(190733, hashtext(v_lock_key));
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.assert_gallery_image_reference_allowed(
  p_public_ids text[],
  p_asset_ids text[],
  p_secure_urls text[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  -- Lock the supplied identifiers even if the asset/job row is not visible yet.
  PERFORM public.lock_gallery_image_references(p_public_ids, p_asset_ids, p_secure_urls);

  IF EXISTS (
    SELECT 1
    FROM public.gallery_images AS image
    WHERE image.deletion_status <> 'active'
      AND (
        image.cloudinary_public_id = ANY(coalesce(p_public_ids, ARRAY[]::text[]))
        OR image.cloudinary_asset_id = ANY(coalesce(p_asset_ids, ARRAY[]::text[]))
        OR image.secure_url = ANY(coalesce(p_secure_urls, ARRAY[]::text[]))
      )
  ) OR EXISTS (
    SELECT 1
    FROM public.gallery_image_cleanup_jobs AS job
    WHERE job.cloudinary_public_id = ANY(coalesce(p_public_ids, ARRAY[]::text[]))
      OR job.cloudinary_asset_id = ANY(coalesce(p_asset_ids, ARRAY[]::text[]))
      OR job.secure_url = ANY(coalesce(p_secure_urls, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'This Gallery asset is pending deletion or has been deleted and cannot be newly referenced.';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.gallery_image_has_external_references(
  p_gallery_image_id uuid,
  p_public_id text,
  p_asset_id text,
  p_secure_url text
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT
    EXISTS (
      SELECT 1
      FROM public.package_images AS image
      WHERE image.cloudinary_public_id = p_public_id
        OR image.secure_url = p_secure_url
    )
    OR EXISTS (
      SELECT 1
      FROM public.packages AS package
      WHERE package.cover_image_url = p_secure_url
        OR p_secure_url = ANY(coalesce(package.gallery_image_urls, ARRAY[]::text[]))
    )
    OR EXISTS (
      SELECT 1
      FROM public.site_hero_media AS hero
      WHERE hero.video_cloudinary_public_id = p_public_id
        OR hero.video_secure_url = p_secure_url
        OR hero.poster_cloudinary_public_id = p_public_id
        OR hero.poster_secure_url = p_secure_url
    )
    OR EXISTS (
      SELECT 1
      FROM public.gallery_images AS image
      WHERE (p_gallery_image_id IS NULL OR image.id <> p_gallery_image_id)
        AND (
          image.cloudinary_public_id = p_public_id
          OR image.cloudinary_asset_id = p_asset_id
          OR image.secure_url = p_secure_url
        )
    )
$function$;

CREATE OR REPLACE FUNCTION public.guard_gallery_image_cleanup_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.assert_gallery_image_reference_allowed(
      ARRAY[NEW.cloudinary_public_id],
      ARRAY[NEW.cloudinary_asset_id],
      ARRAY[NEW.secure_url]
    );
    RETURN NEW;
  END IF;

  IF NEW.cloudinary_public_id IS DISTINCT FROM OLD.cloudinary_public_id
    OR NEW.cloudinary_asset_id IS DISTINCT FROM OLD.cloudinary_asset_id
    OR NEW.secure_url IS DISTINCT FROM OLD.secure_url THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Cloudinary Gallery asset identifiers and URL are immutable.';
  END IF;

  IF OLD.deletion_status <> 'active'
    AND (
      NEW.title IS DISTINCT FROM OLD.title
      OR NEW.caption IS DISTINCT FROM OLD.caption
      OR NEW.alt_text IS DISTINCT FROM OLD.alt_text
      OR NEW.destination_id IS DISTINCT FROM OLD.destination_id
      OR NEW.sort_order IS DISTINCT FROM OLD.sort_order
    ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'Gallery metadata cannot be edited while asset cleanup is pending.';
  END IF;

  IF NEW.deletion_status <> 'active' AND NEW.is_published THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'A Gallery image pending deletion cannot be published.';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.guard_gallery_references_from_package_images()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_gallery_image_reference_allowed(
    ARRAY[NEW.cloudinary_public_id],
    ARRAY[]::text[],
    ARRAY[NEW.secure_url]
  );
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.guard_gallery_references_from_packages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_secure_urls text[] := coalesce(NEW.gallery_image_urls, ARRAY[]::text[]);
BEGIN
  IF NEW.cover_image_url IS NOT NULL THEN
    v_secure_urls := array_append(v_secure_urls, NEW.cover_image_url);
  END IF;
  PERFORM public.assert_gallery_image_reference_allowed(
    ARRAY[]::text[],
    ARRAY[]::text[],
    v_secure_urls
  );
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.guard_gallery_references_from_hero_media()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_gallery_image_reference_allowed(
    ARRAY[NEW.video_cloudinary_public_id, NEW.poster_cloudinary_public_id],
    ARRAY[]::text[],
    ARRAY[NEW.video_secure_url, NEW.poster_secure_url]
  );
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_gallery_cleanup_job_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

CREATE TRIGGER gallery_images_cleanup_state_guard
BEFORE INSERT OR UPDATE ON public.gallery_images
FOR EACH ROW EXECUTE FUNCTION public.guard_gallery_image_cleanup_state();

CREATE TRIGGER package_images_gallery_reference_guard
BEFORE INSERT OR UPDATE ON public.package_images
FOR EACH ROW EXECUTE FUNCTION public.guard_gallery_references_from_package_images();

CREATE TRIGGER packages_gallery_reference_guard
BEFORE INSERT OR UPDATE ON public.packages
FOR EACH ROW EXECUTE FUNCTION public.guard_gallery_references_from_packages();

CREATE TRIGGER site_hero_media_gallery_reference_guard
BEFORE INSERT OR UPDATE ON public.site_hero_media
FOR EACH ROW EXECUTE FUNCTION public.guard_gallery_references_from_hero_media();

CREATE TRIGGER gallery_image_cleanup_jobs_updated_at
BEFORE UPDATE ON public.gallery_image_cleanup_jobs
FOR EACH ROW EXECUTE FUNCTION public.set_gallery_cleanup_job_updated_at();

DROP POLICY IF EXISTS "Public can read published Gallery images" ON public.gallery_images;
CREATE POLICY "Public can read published Gallery images"
ON public.gallery_images FOR SELECT
TO anon, authenticated
USING (
  deletion_status = 'active'
  AND is_published = true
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

REVOKE DELETE ON public.gallery_images FROM authenticated;
GRANT SELECT (deletion_status, deletion_requested_at, cleanup_error)
ON public.gallery_images TO authenticated;

CREATE OR REPLACE FUNCTION public.begin_gallery_image_cleanup(
  p_gallery_image_id uuid,
  p_admin_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_image public.gallery_images%rowtype;
  v_job public.gallery_image_cleanup_jobs%rowtype;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;
  IF p_gallery_image_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A Gallery image ID is required.';
  END IF;

  SELECT * INTO v_image
  FROM public.gallery_images
  WHERE id = p_gallery_image_id;

  IF FOUND THEN
    PERFORM public.lock_gallery_image_references(
      ARRAY[v_image.cloudinary_public_id],
      ARRAY[v_image.cloudinary_asset_id],
      ARRAY[v_image.secure_url]
    );
    SELECT * INTO v_image
    FROM public.gallery_images
    WHERE id = p_gallery_image_id
    FOR UPDATE;
  END IF;

  IF v_image.id IS NOT NULL THEN
    SELECT * INTO v_job
    FROM public.gallery_image_cleanup_jobs
    WHERE cloudinary_public_id = v_image.cloudinary_public_id
    FOR UPDATE;

    IF v_job.id IS NOT NULL AND (
      v_job.cloudinary_asset_id <> v_image.cloudinary_asset_id
      OR v_job.secure_url <> v_image.secure_url
      OR v_job.gallery_image_id IS DISTINCT FROM v_image.id
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup record does not match this Gallery asset.';
    END IF;
    IF v_job.cleanup_status = 'complete' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Cloudinary cleanup is already complete but the Gallery row remains.';
    END IF;
    IF public.gallery_image_has_external_references(
      v_image.id,
      v_image.cloudinary_public_id,
      v_image.cloudinary_asset_id,
      v_image.secure_url
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This asset is referenced by packages, hero media, or another Gallery record. Nothing was deleted.';
    END IF;

    IF v_job.id IS NULL THEN
      INSERT INTO public.gallery_image_cleanup_jobs (
        gallery_image_id,
        cloudinary_public_id,
        cloudinary_asset_id,
        secure_url,
        cleanup_status,
        requested_by
      ) VALUES (
        v_image.id,
        v_image.cloudinary_public_id,
        v_image.cloudinary_asset_id,
        v_image.secure_url,
        'pending_delete',
        p_admin_user_id
      )
      RETURNING * INTO v_job;
    ELSE
      UPDATE public.gallery_image_cleanup_jobs
      SET cleanup_status = 'pending_delete',
          cleanup_error = NULL,
          completion_confirmation = NULL,
          requested_by = p_admin_user_id,
          completed_at = NULL
      WHERE id = v_job.id
      RETURNING * INTO v_job;
    END IF;

    UPDATE public.gallery_images
    SET deletion_status = 'pending_delete',
        deletion_requested_at = now(),
        deletion_requested_by = p_admin_user_id,
        cleanup_error = NULL,
        is_published = false
    WHERE id = v_image.id
    RETURNING * INTO v_image;

    RETURN jsonb_build_object(
      'gallery_image_id', v_image.id,
      'cloudinary_public_id', v_image.cloudinary_public_id,
      'cloudinary_asset_id', v_image.cloudinary_asset_id,
      'secure_url', v_image.secure_url,
      'cleanup_status', v_image.deletion_status,
      'already_completed', false
    );
  END IF;

  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE gallery_image_id = p_gallery_image_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The Gallery image was not found.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[v_job.cloudinary_public_id],
    ARRAY[v_job.cloudinary_asset_id],
    ARRAY[v_job.secure_url]
  );
  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE gallery_image_id = p_gallery_image_id
  FOR UPDATE;

  IF v_job.cleanup_status = 'complete' THEN
    RETURN jsonb_build_object(
      'gallery_image_id', p_gallery_image_id,
      'cloudinary_public_id', v_job.cloudinary_public_id,
      'cloudinary_asset_id', v_job.cloudinary_asset_id,
      'secure_url', v_job.secure_url,
      'cleanup_status', 'complete',
      'already_completed', true
    );
  END IF;
  IF public.gallery_image_has_external_references(
    p_gallery_image_id,
    v_job.cloudinary_public_id,
    v_job.cloudinary_asset_id,
    v_job.secure_url
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This asset is referenced by site content. Cleanup is blocked.';
  END IF;

  UPDATE public.gallery_image_cleanup_jobs
  SET cleanup_status = 'pending_delete',
      cleanup_error = NULL,
      completion_confirmation = NULL,
      requested_by = p_admin_user_id,
      completed_at = NULL
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  RETURN jsonb_build_object(
    'gallery_image_id', p_gallery_image_id,
    'cloudinary_public_id', v_job.cloudinary_public_id,
    'cloudinary_asset_id', v_job.cloudinary_asset_id,
    'secure_url', v_job.secure_url,
    'cleanup_status', v_job.cleanup_status,
    'already_completed', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.begin_gallery_orphan_cleanup(
  p_public_id text,
  p_asset_id text,
  p_secure_url text,
  p_upload_id uuid,
  p_owner_user_id uuid,
  p_admin_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_job public.gallery_image_cleanup_jobs%rowtype;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;
  IF p_public_id IS NULL
    OR p_public_id !~ '^(gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tramper-india/gallery/gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
    OR p_asset_id IS NULL
    OR p_asset_id !~ '^[0-9a-f]{32}$'
    OR p_upload_id IS NULL
    OR p_owner_user_id IS NULL
    OR p_secure_url IS NULL
    OR p_secure_url !~ '^https://res\.cloudinary\.com/[^/]+/image/upload/[^[:space:]]+$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'The orphaned Gallery asset reference is invalid.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[p_public_id],
    ARRAY[p_asset_id],
    ARRAY[p_secure_url]
  );

  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE cloudinary_public_id = p_public_id
  FOR UPDATE;

  IF v_job.id IS NOT NULL THEN
    IF v_job.cloudinary_asset_id <> p_asset_id
      OR v_job.secure_url <> p_secure_url
      OR v_job.upload_id IS DISTINCT FROM p_upload_id
      OR v_job.owner_user_id IS DISTINCT FROM p_owner_user_id
      OR v_job.gallery_image_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This Cloudinary asset is not an eligible Gallery orphan.';
    END IF;
    IF v_job.cleanup_status = 'complete' THEN
      RETURN jsonb_build_object(
        'cloudinary_public_id', p_public_id,
        'cloudinary_asset_id', p_asset_id,
        'secure_url', p_secure_url,
        'cleanup_status', 'complete',
        'already_completed', true
      );
    END IF;
  ELSIF EXISTS (
    SELECT 1
    FROM public.gallery_images AS image
    WHERE image.cloudinary_public_id = p_public_id
      OR image.cloudinary_asset_id = p_asset_id
      OR image.secure_url = p_secure_url
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This image has a Gallery record. Use its Gallery deletion action.';
  END IF;

  IF public.gallery_image_has_external_references(NULL, p_public_id, p_asset_id, p_secure_url) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This asset is referenced by site content and cannot be cleaned up as an orphan.';
  END IF;

  IF v_job.id IS NULL THEN
    INSERT INTO public.gallery_image_cleanup_jobs (
      gallery_image_id,
      upload_id,
      owner_user_id,
      cloudinary_public_id,
      cloudinary_asset_id,
      secure_url,
      cleanup_status,
      requested_by
    ) VALUES (
      NULL,
      p_upload_id,
      p_owner_user_id,
      p_public_id,
      p_asset_id,
      p_secure_url,
      'pending_delete',
      p_admin_user_id
    )
    RETURNING * INTO v_job;
  ELSE
    UPDATE public.gallery_image_cleanup_jobs
    SET cleanup_status = 'pending_delete',
        cleanup_error = NULL,
        requested_by = p_admin_user_id,
        completed_at = NULL
    WHERE id = v_job.id
    RETURNING * INTO v_job;
  END IF;

  RETURN jsonb_build_object(
    'cloudinary_public_id', v_job.cloudinary_public_id,
    'cloudinary_asset_id', v_job.cloudinary_asset_id,
    'secure_url', v_job.secure_url,
    'cleanup_status', v_job.cleanup_status,
    'already_completed', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_gallery_orphan_cleanup_jobs(
  p_admin_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_jobs jsonb;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'upload_id', job.upload_id,
        'owner_user_id', job.owner_user_id,
        'cloudinary_public_id', job.cloudinary_public_id,
        'cloudinary_asset_id', job.cloudinary_asset_id,
        'secure_url', job.secure_url,
        'cleanup_status', job.cleanup_status,
        'cleanup_error', job.cleanup_error,
        'created_at', job.created_at
      )
      ORDER BY job.created_at
    ),
    '[]'::jsonb
  )
  INTO v_jobs
  FROM public.gallery_image_cleanup_jobs AS job
  WHERE job.gallery_image_id IS NULL
    AND job.cleanup_status IN ('pending_delete', 'cleanup_failed');

  RETURN v_jobs;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_gallery_image_cleanup(
  p_gallery_image_id uuid,
  p_public_id text,
  p_asset_id text,
  p_admin_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_job public.gallery_image_cleanup_jobs%rowtype;
  v_claim_token uuid;
  v_lease_expires_at timestamptz;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;
  IF p_public_id IS NULL OR p_asset_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'The exact Gallery asset reference is required.';
  END IF;

  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE cloudinary_public_id = p_public_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The cleanup reservation was not found.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[v_job.cloudinary_public_id],
    ARRAY[v_job.cloudinary_asset_id],
    ARRAY[v_job.secure_url]
  );
  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE cloudinary_public_id = p_public_id
  FOR UPDATE;

  IF v_job.cloudinary_asset_id <> p_asset_id
    OR v_job.gallery_image_id IS DISTINCT FROM p_gallery_image_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup reservation does not match the exact asset.';
  END IF;
  IF v_job.cleanup_status = 'complete' THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'already_completed', true,
      'cleanup_status', 'complete'
    );
  END IF;
  IF v_job.cleanup_status NOT IN ('pending_delete', 'cleanup_failed') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup reservation is not claimable.';
  END IF;

  IF v_job.cleanup_claim_token IS NOT NULL
    AND v_job.cleanup_lease_expires_at > clock_timestamp() THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'already_completed', false,
      'cleanup_status', v_job.cleanup_status,
      'lease_expires_at', v_job.cleanup_lease_expires_at
    );
  END IF;

  v_claim_token := gen_random_uuid();
  v_lease_expires_at := clock_timestamp() + interval '5 minutes';
  UPDATE public.gallery_image_cleanup_jobs
  SET cleanup_status = 'pending_delete',
      cleanup_error = NULL,
      completion_confirmation = NULL,
      cleanup_claim_token = v_claim_token,
      cleanup_lease_expires_at = v_lease_expires_at,
      requested_by = p_admin_user_id,
      completed_at = NULL
  WHERE id = v_job.id;

  RETURN jsonb_build_object(
    'claimed', true,
    'already_completed', false,
    'cleanup_status', 'pending_delete',
    'claim_token', v_claim_token,
    'lease_expires_at', v_lease_expires_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.mark_gallery_image_cleanup_failed(
  p_gallery_image_id uuid,
  p_public_id text,
  p_asset_id text,
  p_cleanup_error text,
  p_admin_user_id uuid,
  p_claim_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_job public.gallery_image_cleanup_jobs%rowtype;
  v_image public.gallery_images%rowtype;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;

  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE cloudinary_public_id = p_public_id;
  IF NOT FOUND OR v_job.cloudinary_asset_id <> p_asset_id
    OR v_job.gallery_image_id IS DISTINCT FROM p_gallery_image_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup job does not match the requested asset.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[v_job.cloudinary_public_id],
    ARRAY[v_job.cloudinary_asset_id],
    ARRAY[v_job.secure_url]
  );
  IF p_gallery_image_id IS NOT NULL THEN
    SELECT * INTO v_image
    FROM public.gallery_images
    WHERE id = p_gallery_image_id
    FOR UPDATE;
  END IF;
  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE id = v_job.id
  FOR UPDATE;

  IF v_job.cleanup_status = 'complete' THEN
    RETURN jsonb_build_object('cleanup_status', 'complete', 'already_completed', true);
  END IF;
  IF p_claim_token IS NULL
    OR v_job.cleanup_claim_token IS DISTINCT FROM p_claim_token
    OR v_job.cleanup_lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup claim is invalid or expired.';
  END IF;

  UPDATE public.gallery_image_cleanup_jobs
  SET cleanup_status = 'cleanup_failed',
      cleanup_error = left(coalesce(nullif(btrim(p_cleanup_error), ''), 'Cloudinary cleanup failed.'), 500),
      cleanup_claim_token = NULL,
      cleanup_lease_expires_at = NULL,
      completed_at = NULL
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  IF p_gallery_image_id IS NOT NULL AND v_image.id IS NOT NULL THEN
    UPDATE public.gallery_images
    SET deletion_status = 'cleanup_failed',
        cleanup_error = v_job.cleanup_error,
        is_published = false
    WHERE id = p_gallery_image_id
      AND cloudinary_public_id = p_public_id
      AND cloudinary_asset_id = p_asset_id;
  END IF;

  RETURN jsonb_build_object(
    'cleanup_status', 'cleanup_failed',
    'cleanup_error', v_job.cleanup_error,
    'record_removed', false,
    'cloudinary_asset_deleted', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_gallery_image_cleanup(
  p_gallery_image_id uuid,
  p_public_id text,
  p_asset_id text,
  p_admin_user_id uuid,
  p_claim_token uuid,
  p_confirmation text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_job public.gallery_image_cleanup_jobs%rowtype;
  v_image public.gallery_images%rowtype;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;
  IF p_confirmation IS NULL
    OR p_confirmation NOT IN ('lookup_not_found', 'destroy_not_found', 'destroy_ok') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A trusted Cloudinary cleanup confirmation is required.';
  END IF;

  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE cloudinary_public_id = p_public_id;
  IF NOT FOUND OR v_job.cloudinary_asset_id <> p_asset_id
    OR v_job.gallery_image_id IS DISTINCT FROM p_gallery_image_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup job does not match the requested asset.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[v_job.cloudinary_public_id],
    ARRAY[v_job.cloudinary_asset_id],
    ARRAY[v_job.secure_url]
  );
  IF p_gallery_image_id IS NOT NULL THEN
    SELECT * INTO v_image
    FROM public.gallery_images
    WHERE id = p_gallery_image_id
    FOR UPDATE;
  END IF;
  SELECT * INTO v_job
  FROM public.gallery_image_cleanup_jobs
  WHERE id = v_job.id
  FOR UPDATE;

  IF v_job.cleanup_status = 'complete' THEN
    RETURN jsonb_build_object(
      'record_removed', p_gallery_image_id IS NOT NULL,
      'cloudinary_asset_deleted', true,
      'cleanup_status', 'complete',
      'already_completed', true,
      'completion_confirmation', v_job.completion_confirmation
    );
  END IF;
  IF p_claim_token IS NULL
    OR v_job.cleanup_claim_token IS DISTINCT FROM p_claim_token
    OR v_job.cleanup_lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup claim is invalid or expired.';
  END IF;
  IF v_job.cleanup_status <> 'pending_delete' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The cleanup job is not ready to be completed. Retry it first.';
  END IF;
  IF public.gallery_image_has_external_references(
    p_gallery_image_id,
    p_public_id,
    p_asset_id,
    v_job.secure_url
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A site reference appeared during cleanup. The Gallery reference was retained.';
  END IF;

  IF p_gallery_image_id IS NOT NULL AND v_image.id IS NOT NULL THEN
    IF v_image.cloudinary_public_id <> p_public_id
      OR v_image.cloudinary_asset_id <> p_asset_id
      OR v_image.deletion_status NOT IN ('pending_delete', 'cleanup_failed') THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The Gallery record changed during cleanup and was retained.';
    END IF;
    DELETE FROM public.gallery_images WHERE id = p_gallery_image_id;
  END IF;

  UPDATE public.gallery_image_cleanup_jobs
  SET cleanup_status = 'complete',
      cleanup_error = NULL,
      completed_at = now(),
      completion_confirmation = p_confirmation,
      cleanup_claim_token = NULL,
      cleanup_lease_expires_at = NULL
  WHERE id = v_job.id;

  RETURN jsonb_build_object(
    'record_removed', p_gallery_image_id IS NOT NULL,
    'cloudinary_asset_deleted', true,
    'cleanup_status', 'complete',
    'already_completed', false,
    'completion_confirmation', p_confirmation
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.remove_gallery_image_from_gallery(
  p_gallery_image_id uuid,
  p_admin_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_image public.gallery_images%rowtype;
BEGIN
  IF p_admin_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users AS admin WHERE admin.user_id = p_admin_user_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Administrator access is required.';
  END IF;

  SELECT * INTO v_image
  FROM public.gallery_images
  WHERE id = p_gallery_image_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The Gallery image was not found.';
  END IF;

  PERFORM public.lock_gallery_image_references(
    ARRAY[v_image.cloudinary_public_id],
    ARRAY[v_image.cloudinary_asset_id],
    ARRAY[v_image.secure_url]
  );
  SELECT * INTO v_image
  FROM public.gallery_images
  WHERE id = p_gallery_image_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The Gallery image was already removed.';
  END IF;
  IF v_image.deletion_status <> 'active' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This image has pending Cloudinary cleanup; retry cleanup instead of removing its record.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.gallery_image_cleanup_jobs AS job
    WHERE job.cloudinary_public_id = v_image.cloudinary_public_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A cleanup job exists for this asset. Retry permanent deletion instead.';
  END IF;

  DELETE FROM public.gallery_images WHERE id = v_image.id;
  RETURN jsonb_build_object(
    'record_removed', true,
    'cloudinary_asset_deleted', false,
    'cloudinary_asset_preserved', true
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.prevent_gallery_cleanup_job_references()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_gallery_image_reference_allowed(
    ARRAY[NEW.cloudinary_public_id],
    ARRAY[NEW.cloudinary_asset_id],
    ARRAY[NEW.secure_url]
  );
  RETURN NEW;
END;
$function$;

CREATE TRIGGER gallery_cleanup_job_reference_guard
BEFORE INSERT ON public.gallery_image_cleanup_jobs
FOR EACH ROW EXECUTE FUNCTION public.prevent_gallery_cleanup_job_references();

REVOKE ALL ON FUNCTION public.lock_gallery_image_references(text[], text[], text[])
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_gallery_image_reference_allowed(text[], text[], text[])
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gallery_image_has_external_references(uuid, text, text, text)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_gallery_image_cleanup_state()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_gallery_references_from_package_images()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_gallery_references_from_packages()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_gallery_references_from_hero_media()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_gallery_cleanup_job_updated_at()
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_gallery_cleanup_job_references()
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.begin_gallery_image_cleanup(uuid, uuid)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.begin_gallery_orphan_cleanup(text, text, text, uuid, uuid, uuid)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_gallery_orphan_cleanup_jobs(uuid)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_gallery_image_cleanup(uuid, text, text, uuid)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_gallery_image_cleanup_failed(uuid, text, text, text, uuid, uuid)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_gallery_image_cleanup(uuid, text, text, uuid, uuid, text)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remove_gallery_image_from_gallery(uuid, uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_gallery_image_cleanup(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.begin_gallery_orphan_cleanup(text, text, text, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_gallery_orphan_cleanup_jobs(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_gallery_image_cleanup(uuid, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_gallery_image_cleanup_failed(uuid, text, text, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_gallery_image_cleanup(uuid, text, text, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.remove_gallery_image_from_gallery(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;