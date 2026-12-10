-- Separate signing, verification and deletion quotas without changing the
-- site_hero_media or package image schemas.
BEGIN;

ALTER TABLE public.hero_video_upload_rate_limits
  ADD COLUMN operation text NOT NULL DEFAULT 'sign';

ALTER TABLE public.hero_video_upload_rate_limits
  DROP CONSTRAINT hero_video_upload_rate_limits_pkey;

ALTER TABLE public.hero_video_upload_rate_limits
  ADD CONSTRAINT hero_video_upload_rate_limits_operation_check
    CHECK (operation IN ('sign', 'verify', 'delete')),
  ADD CONSTRAINT hero_video_upload_rate_limits_pkey
    PRIMARY KEY (user_id, operation);

DROP FUNCTION public.consume_hero_video_upload_rate_limit();

CREATE FUNCTION public.consume_hero_video_upload_rate_limit(p_operation text DEFAULT 'sign')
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
  IF p_operation IS NULL OR p_operation NOT IN ('sign', 'verify', 'delete') THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'Unsupported hero video rate-limit operation.';
  END IF;

  IF v_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users a WHERE a.user_id = v_user_id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'Only authorized administrators can request hero video operations.';
  END IF;

  INSERT INTO public.hero_video_upload_rate_limits AS rl
    (user_id, operation, window_started_at, request_count)
  VALUES (v_user_id, p_operation, v_now, 1)
  ON CONFLICT (user_id, operation) DO UPDATE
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

REVOKE ALL ON FUNCTION public.consume_hero_video_upload_rate_limit(text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_hero_video_upload_rate_limit(text)
TO authenticated;

COMMIT;
