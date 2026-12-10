-- TRAMPER India public company settings.
-- Review this migration and verify the target Supabase schema before applying it.
BEGIN;

DO $preflight$
BEGIN
  IF to_regclass('public.admin_users') IS NULL OR NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'admin_users'
      AND column_name = 'user_id'
  ) THEN
    RAISE EXCEPTION 'Expected public.admin_users(user_id) was not found. Review the administrator schema before applying site settings.';
  END IF;

  IF to_regclass('public.site_settings') IS NOT NULL THEN
    RAISE EXCEPTION 'public.site_settings already exists. Inspect its columns and policies, then adapt this migration to reuse the existing table.';
  END IF;
END
$preflight$;

CREATE TABLE public.site_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  company_name text NOT NULL DEFAULT 'TRAMPER India'
    CHECK (company_name = btrim(company_name) AND length(company_name) BETWEEN 1 AND 120),
  contact_email text
    CHECK (
      contact_email IS NULL
      OR (
        contact_email = btrim(contact_email)
        AND contact_email ~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
      )
    ),
  contact_phone text
    CHECK (contact_phone IS NULL OR contact_phone ~ '^\+[1-9][0-9]{6,14}$'),
  whatsapp_number text
    CHECK (whatsapp_number IS NULL OR whatsapp_number ~ '^\+[1-9][0-9]{6,14}$'),
  office_address text
    CHECK (office_address IS NULL OR length(office_address) <= 500),
  instagram_url text
    CHECK (instagram_url IS NULL OR instagram_url ~* '^https://[^[:space:]]+$'),
  facebook_url text
    CHECK (facebook_url IS NULL OR facebook_url ~* '^https://[^[:space:]]+$'),
  youtube_url text
    CHECK (youtube_url IS NULL OR youtube_url ~* '^https://[^[:space:]]+$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE OR REPLACE FUNCTION public.set_site_settings_updated_at()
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

REVOKE ALL ON FUNCTION public.set_site_settings_updated_at()
FROM PUBLIC, anon, authenticated;

CREATE TRIGGER site_settings_updated_at
BEFORE INSERT OR UPDATE ON public.site_settings
FOR EACH ROW EXECUTE FUNCTION public.set_site_settings_updated_at();

ALTER TABLE public.site_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public can read company settings"
ON public.site_settings FOR SELECT
TO anon, authenticated
USING (id = 1);

CREATE POLICY "Administrators can insert company settings"
ON public.site_settings FOR INSERT
TO authenticated
WITH CHECK (
  id = 1
  AND EXISTS (
    SELECT 1
    FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
);

CREATE POLICY "Administrators can update company settings"
ON public.site_settings FOR UPDATE
TO authenticated
USING (
  id = 1
  AND EXISTS (
    SELECT 1
    FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
)
WITH CHECK (
  id = 1
  AND EXISTS (
    SELECT 1
    FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
);

-- Only company fields intended for public display are selectable.
-- In particular, updated_by is never exposed to anonymous or authenticated clients.
REVOKE ALL ON public.site_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  company_name,
  contact_email,
  contact_phone,
  whatsapp_number,
  office_address,
  instagram_url,
  facebook_url,
  youtube_url
) ON public.site_settings TO anon, authenticated;

-- Permit authenticated clients to read the last-updated timestamp.
GRANT SELECT (updated_at)
ON public.site_settings
TO authenticated;

GRANT INSERT, UPDATE ON public.site_settings TO authenticated;

INSERT INTO public.site_settings (id, company_name)
VALUES (1, 'TRAMPER India');

COMMIT;
