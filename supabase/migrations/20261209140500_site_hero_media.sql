-- TRAMPER India: administrator-managed hero media
-- Run once in Supabase SQL Editor on the intended project.
-- A poster image is required for every saved configuration.
BEGIN;

CREATE TABLE public.site_hero_media (
  id uuid PRIMARY KEY DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
  media_type text NOT NULL CHECK (media_type IN ('image', 'video')),
  video_cloudinary_public_id text,
  video_secure_url text,
  poster_cloudinary_public_id text NOT NULL,
  poster_secure_url text NOT NULL,
  mobile_video_enabled boolean NOT NULL DEFAULT false,
  is_published boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT site_hero_media_singleton
    CHECK (id = '00000000-0000-0000-0000-000000000001'::uuid),
  CONSTRAINT site_hero_media_poster_id
    CHECK (NULLIF(btrim(poster_cloudinary_public_id), '') IS NOT NULL),
  CONSTRAINT site_hero_media_poster_url
    CHECK (poster_secure_url LIKE 'https://res.cloudinary.com/%/image/upload/%'),
  CONSTRAINT site_hero_media_video_fields
    CHECK (
      (media_type = 'image'
        AND video_cloudinary_public_id IS NULL
        AND video_secure_url IS NULL)
      OR
      (media_type = 'video'
        AND NULLIF(btrim(video_cloudinary_public_id), '') IS NOT NULL
        AND video_secure_url IS NOT NULL
        AND video_secure_url LIKE 'https://res.cloudinary.com/%/video/upload/%')
    )
);

CREATE OR REPLACE FUNCTION public.set_site_hero_media_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_site_hero_media_updated_at() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER site_hero_media_updated_at
BEFORE UPDATE ON public.site_hero_media
FOR EACH ROW EXECUTE FUNCTION public.set_site_hero_media_updated_at();

ALTER TABLE public.site_hero_media ENABLE ROW LEVEL SECURITY;

-- The configured hero is publicly readable only after publication.
CREATE POLICY "Public can read published hero media"
ON public.site_hero_media FOR SELECT
TO anon, authenticated
USING (is_published = true);

CREATE POLICY "Administrators can read hero media"
ON public.site_hero_media FOR SELECT
TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.admin_users a
  WHERE a.user_id = (SELECT auth.uid())
));

CREATE POLICY "Administrators can insert hero media"
ON public.site_hero_media FOR INSERT
TO authenticated
WITH CHECK (
  updated_by = (SELECT auth.uid())
  AND EXISTS (
    SELECT 1 FROM public.admin_users a
    WHERE a.user_id = (SELECT auth.uid())
  )
);

CREATE POLICY "Administrators can update hero media"
ON public.site_hero_media FOR UPDATE
TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.admin_users a
  WHERE a.user_id = (SELECT auth.uid())
))
WITH CHECK (
  updated_by = (SELECT auth.uid())
  AND EXISTS (
    SELECT 1 FROM public.admin_users a
    WHERE a.user_id = (SELECT auth.uid())
  )
);

-- No client DELETE policy: preserve the single site configuration.
-- Use is_published=false or switch to media_type='image' instead.
REVOKE ALL ON public.site_hero_media FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.site_hero_media TO anon, authenticated;
GRANT INSERT, UPDATE ON public.site_hero_media TO authenticated;

-- Rate-limit bookkeeping is never directly accessible from the browser.
CREATE TABLE public.hero_video_upload_rate_limits (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count BETWEEN 1 AND 20)
);

ALTER TABLE public.hero_video_upload_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hero_video_upload_rate_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consume_hero_video_upload_rate_limit()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_count integer;
BEGIN
  IF v_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users a WHERE a.user_id = v_user_id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'Only authorized administrators can request hero video operations.';
  END IF;

  -- Atomic UPSERT: once 20 requests are recorded, further requests
  -- return false without incrementing the counter. The one-hour
  -- window resets on the next request after it expires.
  INSERT INTO public.hero_video_upload_rate_limits AS rl
    (user_id, window_started_at, request_count)
  VALUES (v_user_id, v_now, 1)
  ON CONFLICT (user_id) DO UPDATE
    SET window_started_at = CASE
          WHEN rl.window_started_at <= v_now - interval '1 hour' THEN v_now
          ELSE rl.window_started_at
        END,
        request_count = CASE
          WHEN rl.window_started_at <= v_now - interval '1 hour' THEN 1
          ELSE rl.request_count + 1
        END
    WHERE rl.window_started_at <= v_now - interval '1 hour'
       OR rl.request_count < 20
  RETURNING request_count INTO v_count;

  RETURN v_count IS NOT NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.consume_hero_video_upload_rate_limit()
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_hero_video_upload_rate_limit()
TO authenticated;

COMMIT;
