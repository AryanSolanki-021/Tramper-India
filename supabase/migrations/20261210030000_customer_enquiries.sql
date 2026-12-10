-- TRAMPER India: secure customer enquiry storage.
-- Apply only once, after confirming the target Supabase schema.
-- This migration does not enable public direct INSERT access.
BEGIN;

DO $preflight$
DECLARE
  v_packages_id_type text;
BEGIN
  IF to_regclass('public.packages') IS NULL
    OR to_regclass('public.destinations') IS NULL
    OR to_regclass('public.admin_users') IS NULL THEN
    RAISE EXCEPTION 'Expected public.packages, public.destinations, and public.admin_users tables before creating customer enquiries.';
  END IF;

  SELECT data_type
  INTO v_packages_id_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'packages'
    AND column_name = 'id';

  IF v_packages_id_type IS DISTINCT FROM 'uuid'
    OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'packages' AND column_name = 'slug'
    )
    OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'packages' AND column_name = 'status'
    )
    OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'packages' AND column_name = 'destination_id'
    )
    OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'destinations' AND column_name = 'is_published'
    )
    OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_users' AND column_name = 'user_id'
    ) THEN
    RAISE EXCEPTION 'The package, destination, or administrator schema differs from the expected TRAMPER schema. Review this migration before applying.';
  END IF;

  IF to_regclass('public.customer_enquiries') IS NOT NULL
    OR to_regnamespace('customer_enquiry_private') IS NOT NULL
    OR to_regclass('customer_enquiry_private.customer_enquiry_rate_limits') IS NOT NULL
    OR to_regprocedure('public.consume_customer_enquiry_rate_limit(text)') IS NOT NULL THEN
    RAISE EXCEPTION 'Customer enquiry storage or rate-limit objects already exist. Inspect them before applying this migration.';
  END IF;
END
$preflight$;

CREATE TABLE public.customer_enquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL
    CHECK (full_name = btrim(full_name) AND length(full_name) BETWEEN 1 AND 120),
  mobile_number text NOT NULL
    CHECK (mobile_number ~ '^\+[1-9][0-9]{6,14}$'),
  email text
    CHECK (
      email IS NULL OR (
        email = btrim(email)
        AND length(email) <= 254
        AND email ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$'
      )
    ),
  interested_package text
    CHECK (
      interested_package IS NULL
      OR (interested_package = btrim(interested_package) AND length(interested_package) <= 160)
    ),
  package_id uuid REFERENCES public.packages(id) ON DELETE SET NULL,
  expected_travel_date date,
  number_of_travellers integer CHECK (number_of_travellers IS NULL OR number_of_travellers > 0),
  message text
    CHECK (message IS NULL OR (message = btrim(message) AND length(message) <= 1500)),
  enquiry_source text NOT NULL
    CHECK (enquiry_source IN ('header', 'home_enquiry', 'package_detail', 'contact_page')),
  source_page text
    CHECK (source_page IS NULL OR source_page ~ '^/[[:alnum:]_./-]{0,199}$'),
  crm_status text NOT NULL DEFAULT 'pending'
    CHECK (crm_status IN ('pending', 'synced', 'failed')),
  zoho_lead_id text
    CHECK (zoho_lead_id IS NULL OR (zoho_lead_id = btrim(zoho_lead_id) AND length(zoho_lead_id) <= 128)),
  crm_attempt_count integer NOT NULL DEFAULT 0 CHECK (crm_attempt_count >= 0),
  last_crm_error text
    CHECK (
      last_crm_error IS NULL OR (
        length(last_crm_error) BETWEEN 1 AND 500
        AND last_crm_error !~ '[[:cntrl:]]'
      )
    ),
  idempotency_key_hash text NOT NULL UNIQUE
    CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
  request_fingerprint text NOT NULL
    CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.customer_enquiries IS
  'Production retention target: retain enquiries for 24 months from created_at, subject to approved legal/privacy requirements and active CRM processing. No automatic enquiry deletion is configured; an authorized operator must review and manually delete or irreversibly anonymize expired records.';
COMMENT ON COLUMN public.customer_enquiries.last_crm_error IS
  'Sanitized server-side error summary only; never store raw CRM responses or customer data.';
COMMENT ON COLUMN public.customer_enquiries.idempotency_key_hash IS
  'HMAC-SHA-256 of the client idempotency key; the raw key is never stored.';
COMMENT ON COLUMN public.customer_enquiries.request_fingerprint IS
  'HMAC-SHA-256 of the normalized request; used to reject idempotency-key reuse with changed data.';

CREATE INDEX customer_enquiries_created_at_idx
  ON public.customer_enquiries (created_at DESC);
CREATE INDEX customer_enquiries_crm_pending_idx
  ON public.customer_enquiries (created_at)
  WHERE crm_status = 'pending';
CREATE INDEX customer_enquiries_package_id_idx
  ON public.customer_enquiries (package_id)
  WHERE package_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.set_customer_enquiry_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_customer_enquiry_updated_at()
FROM PUBLIC, anon, authenticated;

CREATE TRIGGER customer_enquiries_updated_at
BEFORE UPDATE ON public.customer_enquiries
FOR EACH ROW EXECUTE FUNCTION public.set_customer_enquiry_updated_at();

ALTER TABLE public.customer_enquiries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_enquiries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.customer_enquiries TO authenticated;

-- Edge Functions may insert new enquiries using a server-side service-role client.
-- Future Zoho synchronization may update only these four CRM fields via ordinary
-- column privileges, rather than getting broad UPDATE permission on customer data.
GRANT SELECT, INSERT ON public.customer_enquiries TO service_role;
REVOKE UPDATE ON public.customer_enquiries FROM service_role;
GRANT UPDATE (
  crm_status,
  zoho_lead_id,
  crm_attempt_count,
  last_crm_error
) ON public.customer_enquiries TO service_role;

CREATE POLICY "Administrators can read customer enquiries"
ON public.customer_enquiries FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.admin_users AS admin
    WHERE admin.user_id = (SELECT auth.uid())
  )
);

CREATE SCHEMA customer_enquiry_private;
REVOKE ALL ON SCHEMA customer_enquiry_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE customer_enquiry_private.customer_enquiry_rate_limits (
  ip_hash text NOT NULL CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (ip_hash, window_started_at)
);

CREATE INDEX customer_enquiry_rate_limits_window_idx
  ON customer_enquiry_private.customer_enquiry_rate_limits (window_started_at);

ALTER TABLE customer_enquiry_private.customer_enquiry_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_enquiry_private.customer_enquiry_rate_limits
FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.consume_customer_enquiry_rate_limit(p_ip_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window_started_at timestamptz;
  v_request_count integer;
BEGIN
  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid customer enquiry rate-limit key.';
  END IF;

  v_window_started_at := to_timestamp(
    floor(extract(epoch FROM v_now) / 900) * 900
  );

  INSERT INTO customer_enquiry_private.customer_enquiry_rate_limits AS limits
    (ip_hash, window_started_at, request_count)
  VALUES (p_ip_hash, v_window_started_at, 1)
  ON CONFLICT (ip_hash, window_started_at) DO UPDATE
    SET request_count = limits.request_count + 1
    WHERE limits.request_count < 5
  RETURNING request_count INTO v_request_count;

  RETURN v_request_count IS NOT NULL;
END;
$function$;

ALTER FUNCTION public.consume_customer_enquiry_rate_limit(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.consume_customer_enquiry_rate_limit(text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_customer_enquiry_rate_limit(text)
TO service_role;

COMMENT ON FUNCTION public.consume_customer_enquiry_rate_limit(text) IS
  'Atomically consumes one request from a 5-per-15-minute IP-hash window. Expired-row maintenance is performed separately by a database operator.';

NOTIFY pgrst, 'reload schema';
COMMIT;