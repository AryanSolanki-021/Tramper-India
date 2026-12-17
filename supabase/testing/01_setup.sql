-- Disposable Supabase cloud project setup for Zoho automatic-sync SQL tests.
-- Run only in the project tramper-india-testing (or another disposable project).
-- Required order:
--   1. Supabase-managed auth.uid(), pg_catalog, and anon/authenticated/service_role.
--   2. Minimal public.destinations, public.packages, and public.admin_users test dependencies.
--   3. 20261210030000_customer_enquiries.sql.
--   4. 20261211010000_zoho_crm_sync.sql.
--   5. 20261218010000_zoho_automatic_sync.sql.
-- This file inlines steps 2-5. Do not run if customer enquiry objects already exist.
-- It contains no customer data, credentials, or Zoho calls.

DO $preflight$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'This setup requires the standard Supabase auth.uid() function and API roles.';
  END IF;
END
$preflight$;

BEGIN;
CREATE TABLE IF NOT EXISTS public.destinations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  is_published boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS public.packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  status text NOT NULL,
  destination_id uuid REFERENCES public.destinations(id)
);
CREATE TABLE IF NOT EXISTS public.admin_users (
  user_id uuid PRIMARY KEY
);
COMMIT;


-- BEGIN INLINE MIGRATION: 20261210030000_customer_enquiries.sql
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
-- END INLINE MIGRATION: 20261210030000_customer_enquiries.sql

-- BEGIN INLINE MIGRATION: 20261211010000_zoho_crm_sync.sql
-- Zoho CRM synchronization leases, durable create state, reconciliation, and server-only worker RPCs.
-- This Phase 4 migration is pending and must be reviewed before application.
BEGIN;

ALTER TABLE public.customer_enquiries
  ADD COLUMN crm_next_attempt_at timestamptz DEFAULT now(),
  ADD COLUMN crm_claim_token uuid,
  ADD COLUMN crm_claimed_until timestamptz,
  ADD COLUMN crm_last_attempt_at timestamptz,
  ADD COLUMN crm_manual_retry_count smallint NOT NULL DEFAULT 0
    CHECK (crm_manual_retry_count BETWEEN 0 AND 1),
  ADD COLUMN crm_sync_state text NOT NULL DEFAULT 'not_started'
    CHECK (crm_sync_state IN (
      'not_started',
      'claimed',
      'request_started',
      'reconciliation_required',
      'synced'
    )),
  ADD COLUMN crm_reconciliation_resolved_at timestamptz,
  ADD COLUMN crm_reconciliation_resolution text
    CHECK (crm_reconciliation_resolution IS NULL OR crm_reconciliation_resolution IN ('confirmed_synced', 'retry_authorized')),
  ADD COLUMN crm_reconciliation_note text,
  ADD COLUMN crm_reconciliation_operator text,
  ADD CONSTRAINT customer_enquiries_crm_lease_pair_check
    CHECK ((crm_claim_token IS NULL) = (crm_claimed_until IS NULL)),
  ADD CONSTRAINT customer_enquiries_crm_state_lease_check
    CHECK (
      (crm_sync_state IN ('claimed', 'request_started') AND crm_claim_token IS NOT NULL)
      OR (crm_sync_state NOT IN ('claimed', 'request_started') AND crm_claim_token IS NULL)
    ),
  ADD CONSTRAINT customer_enquiries_crm_reconciliation_audit_check
    CHECK (
      (crm_reconciliation_resolved_at IS NULL
        AND crm_reconciliation_resolution IS NULL
        AND crm_reconciliation_note IS NULL
        AND crm_reconciliation_operator IS NULL)
      OR (crm_reconciliation_resolved_at IS NOT NULL
        AND crm_reconciliation_resolution IS NOT NULL
        AND crm_reconciliation_note IS NOT NULL
        AND crm_reconciliation_operator IS NOT NULL)
    );

UPDATE public.customer_enquiries
SET crm_sync_state = CASE
  WHEN crm_status = 'synced' THEN 'synced'
  WHEN crm_status = 'failed' AND last_crm_error = 'zoho_response_unconfirmed'
    THEN 'reconciliation_required'
  ELSE 'not_started'
END;

CREATE TABLE customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  enquiry_id uuid NOT NULL REFERENCES public.customer_enquiries(id),
  resolution text NOT NULL CHECK (resolution IN ('confirmed_synced', 'retry_authorized')),
  operator text NOT NULL CHECK (length(btrim(operator)) BETWEEN 1 AND 120),
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 10 AND 1000),
  attempt_count integer NOT NULL CHECK (attempt_count >= 0),
  manual_retry_count smallint NOT NULL CHECK (manual_retry_count BETWEEN 0 AND 1),
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit
  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit
  FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX customer_enquiry_zoho_reconciliation_audit_enquiry_idx
  ON customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit (enquiry_id, resolved_at DESC);

CREATE INDEX customer_enquiries_crm_retry_idx
  ON public.customer_enquiries (crm_next_attempt_at, created_at)
  WHERE crm_status = 'pending' AND crm_sync_state = 'not_started';

COMMENT ON COLUMN public.customer_enquiries.crm_next_attempt_at IS
  'Earliest retry time; managed only by the server-side Zoho sync worker.';
COMMENT ON COLUMN public.customer_enquiries.crm_claim_token IS
  'Fencing token for the current Zoho sync lease; cleared on completion, safe release, or uncertain-outcome hold.';
COMMENT ON COLUMN public.customer_enquiries.crm_claimed_until IS
  'Lease expiry; expired claimed rows are retryable, while expired request_started rows require manual reconciliation.';
COMMENT ON COLUMN public.customer_enquiries.crm_last_attempt_at IS
  'Timestamp of the most recently claimed Zoho sync attempt.';
COMMENT ON COLUMN public.customer_enquiries.crm_manual_retry_count IS
  'Number of operator-authorized attempts beyond the automatic limit; capped at one for the lifetime of an enquiry.';
COMMENT ON COLUMN public.customer_enquiries.crm_sync_state IS
  'Durable lifecycle: not_started -> claimed -> request_started -> synced or reconciliation_required. A crashed claimed row is retryable; a crashed request_started row is not.';
COMMENT ON COLUMN public.customer_enquiries.crm_reconciliation_resolution IS
  'Last operator resolution: confirmed_synced or retry_authorized after manual Zoho inspection.';
COMMENT ON COLUMN public.customer_enquiries.last_crm_error IS
  'Sanitized CRM outcome code; zoho_response_unconfirmed is a manual-reconciliation hold and is never auto-claimed.';

-- Phase 3 granted only CRM-column UPDATE privileges. Phase 4 mutates these fields
-- through SECURITY DEFINER RPCs so the worker key cannot issue arbitrary updates.
REVOKE UPDATE ON public.customer_enquiries FROM service_role;
REVOKE UPDATE (
  crm_status,
  zoho_lead_id,
  crm_attempt_count,
  last_crm_error
) ON public.customer_enquiries FROM service_role;

CREATE FUNCTION public.claim_customer_enquiries_for_zoho(
  p_claim_token uuid,
  p_enquiry_ids uuid[] DEFAULT NULL,
  p_created_after timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 300
)
RETURNS SETOF public.customer_enquiries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_claim_token IS NULL
    OR p_limit IS NULL OR p_limit < 1 OR p_limit > 5
    OR p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 600
    OR (p_enquiry_ids IS NULL AND p_created_after IS NULL)
    OR (p_enquiry_ids IS NOT NULL AND cardinality(p_enquiry_ids) > 25) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho enquiry claim request.';
  END IF;

  -- Recover only leases whose durable state proves no create request was started.
  UPDATE public.customer_enquiries
  SET crm_sync_state = 'not_started',
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE crm_status = 'pending'
    AND crm_sync_state = 'claimed'
    AND crm_claimed_until <= v_now
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  UPDATE public.customer_enquiries
  SET crm_status = 'failed',
      last_crm_error = 'zoho_retry_exhausted',
      crm_next_attempt_at = NULL
  WHERE crm_status = 'pending'
    AND crm_sync_state = 'not_started'
    AND crm_attempt_count >= 8
    AND NOT (
      crm_attempt_count = 8
      AND crm_manual_retry_count = 1
      AND last_crm_error = 'manual_retry_authorized'
    )
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  -- Any expired lease after request_started is uncertain, not retryable.
  UPDATE public.customer_enquiries
  SET crm_status = 'failed',
      crm_sync_state = 'reconciliation_required',
      last_crm_error = 'zoho_response_unconfirmed',
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE crm_sync_state = 'request_started'
    AND crm_claimed_until <= v_now
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  RETURN QUERY
  WITH candidates AS (
    SELECT enquiry.id
    FROM public.customer_enquiries AS enquiry
    WHERE enquiry.crm_status = 'pending'
      AND enquiry.crm_sync_state = 'not_started'
      AND (
        enquiry.crm_attempt_count < 8
        OR (
          enquiry.crm_attempt_count = 8
          AND enquiry.crm_manual_retry_count = 1
          AND enquiry.last_crm_error = 'manual_retry_authorized'
        )
      )
      AND enquiry.crm_next_attempt_at <= v_now
      AND (p_enquiry_ids IS NULL OR enquiry.id = ANY (p_enquiry_ids))
      AND (p_created_after IS NULL OR enquiry.created_at >= p_created_after)
    ORDER BY enquiry.crm_next_attempt_at, enquiry.created_at, enquiry.id
    LIMIT p_limit
    FOR UPDATE OF enquiry SKIP LOCKED
  )
  UPDATE public.customer_enquiries AS enquiry
  SET crm_sync_state = 'claimed',
      crm_claim_token = p_claim_token,
      crm_claimed_until = v_now + make_interval(secs => p_lease_seconds),
      crm_last_attempt_at = v_now,
      crm_attempt_count = enquiry.crm_attempt_count + 1
  FROM candidates
  WHERE enquiry.id = candidates.id
  RETURNING enquiry.*;
END;
$function$;

CREATE FUNCTION public.start_customer_enquiry_zoho_create(
  p_enquiry_id uuid,
  p_claim_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_enquiry_id IS NULL OR p_claim_token IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho create start request.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_sync_state = 'request_started'
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state = 'claimed'
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE FUNCTION public.complete_customer_enquiry_zoho(
  p_enquiry_id uuid,
  p_claim_token uuid,
  p_zoho_lead_id text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_enquiry_id IS NULL
    OR p_claim_token IS NULL
    OR p_zoho_lead_id IS NULL
    OR p_zoho_lead_id !~ '^[0-9]{1,32}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho sync completion.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_status = 'synced',
      crm_sync_state = 'synced',
      zoho_lead_id = p_zoho_lead_id,
      last_crm_error = NULL,
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state = 'request_started'
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE FUNCTION public.fail_customer_enquiry_zoho(
  p_enquiry_id uuid,
  p_claim_token uuid,
  p_error_code text,
  p_permanent boolean,
  p_next_attempt_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
  v_reconciliation boolean;
BEGIN
  IF p_enquiry_id IS NULL
    OR p_claim_token IS NULL
    OR p_error_code IS NULL
    OR p_error_code NOT IN (
      'zoho_auth_failed',
      'zoho_layout_configuration',
      'zoho_invalid_lead_data',
      'zoho_rate_limited',
      'zoho_server_error',
      'zoho_network_error',
      'zoho_response_unconfirmed'
    )
    OR p_permanent IS NULL
    OR (NOT p_permanent AND (
      p_next_attempt_at IS NULL
      OR p_next_attempt_at <= clock_timestamp()
      OR p_next_attempt_at > clock_timestamp() + interval '24 hours'
    ))
    OR (p_error_code = 'zoho_response_unconfirmed' AND NOT p_permanent) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho sync failure update.';
  END IF;

  v_reconciliation := p_error_code = 'zoho_response_unconfirmed';

  UPDATE public.customer_enquiries
  SET crm_status = CASE
        WHEN v_reconciliation OR p_permanent OR crm_attempt_count >= 8 THEN 'failed'
        ELSE 'pending'
      END,
      crm_sync_state = CASE
        WHEN v_reconciliation THEN 'reconciliation_required'
        ELSE 'not_started'
      END,
      last_crm_error = p_error_code,
      crm_next_attempt_at = CASE
        WHEN v_reconciliation OR p_permanent OR crm_attempt_count >= 8 THEN NULL
        ELSE p_next_attempt_at
      END,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state IN ('claimed', 'request_started')
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp()
    AND (
      crm_sync_state = 'claimed'
      OR (
        crm_sync_state = 'request_started'
        AND (
          p_error_code = 'zoho_rate_limited'
          OR (
            p_permanent
            AND p_error_code IN (
              'zoho_auth_failed',
              'zoho_invalid_lead_data',
              'zoho_layout_configuration',
              'zoho_response_unconfirmed'
            )
          )
        )
      )
    );

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE FUNCTION public.resolve_customer_enquiry_zoho_reconciliation(
  p_enquiry_id uuid,
  p_resolution text,
  p_operator text,
  p_note text,
  p_zoho_lead_id text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_enquiry_id IS NULL
    OR p_resolution IS NULL
    OR p_resolution NOT IN ('confirmed_synced', 'retry_authorized')
    OR p_operator IS NULL OR length(btrim(p_operator)) NOT BETWEEN 1 AND 120
    OR p_note IS NULL OR length(btrim(p_note)) NOT BETWEEN 10 AND 1000
    OR (p_resolution = 'confirmed_synced'
      AND (p_zoho_lead_id IS NULL OR p_zoho_lead_id !~ '^[0-9]{1,32}$'))
    OR (p_resolution = 'retry_authorized' AND p_zoho_lead_id IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho reconciliation resolution.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_status = CASE
        WHEN p_resolution = 'confirmed_synced' THEN 'synced'
        ELSE 'pending'
      END,
      crm_sync_state = CASE
        WHEN p_resolution = 'confirmed_synced' THEN 'synced'
        ELSE 'not_started'
      END,
      zoho_lead_id = CASE
        WHEN p_resolution = 'confirmed_synced' THEN p_zoho_lead_id
        ELSE NULL
      END,
      last_crm_error = CASE
        WHEN p_resolution = 'confirmed_synced' THEN NULL
        ELSE 'manual_retry_authorized'
      END,
      crm_next_attempt_at = CASE
        WHEN p_resolution = 'confirmed_synced' THEN NULL
        ELSE clock_timestamp()
      END,
      crm_claim_token = NULL,
      crm_claimed_until = NULL,
      crm_reconciliation_resolved_at = clock_timestamp(),
      crm_reconciliation_resolution = p_resolution,
      crm_reconciliation_note = btrim(p_note),
      crm_reconciliation_operator = btrim(p_operator),
      crm_manual_retry_count = crm_manual_retry_count
        + CASE WHEN p_resolution = 'retry_authorized' THEN 1 ELSE 0 END
  WHERE id = p_enquiry_id
    AND zoho_lead_id IS NULL
    AND (
      (
        crm_status = 'failed'
        AND crm_sync_state = 'reconciliation_required'
        AND last_crm_error = 'zoho_response_unconfirmed'
      )
      OR (
        crm_status = 'pending'
        AND crm_sync_state = 'request_started'
        AND crm_claimed_until <= clock_timestamp()
      )
    )
    AND (
      p_resolution <> 'retry_authorized'
      OR (crm_manual_retry_count = 0 AND crm_attempt_count <= 8)
    );

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 1 THEN
    INSERT INTO customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit (
      enquiry_id,
      resolution,
      operator,
      note,
      attempt_count,
      manual_retry_count
    )
    SELECT
      id,
      p_resolution,
      btrim(p_operator),
      btrim(p_note),
      crm_attempt_count,
      crm_manual_retry_count
    FROM public.customer_enquiries
    WHERE id = p_enquiry_id;
  END IF;
  RETURN v_updated = 1;
END;
$function$;

ALTER FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  OWNER TO postgres;
ALTER FUNCTION public.start_customer_enquiry_zoho_create(uuid, uuid)
  OWNER TO postgres;
ALTER FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  OWNER TO postgres;
ALTER FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  OWNER TO postgres;
ALTER FUNCTION public.resolve_customer_enquiry_zoho_reconciliation(uuid, text, text, text, text)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.start_customer_enquiry_zoho_create(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_customer_enquiry_zoho_reconciliation(uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.start_customer_enquiry_zoho_create(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  TO service_role;

COMMENT ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer) IS
  'Claims pending enquiries. Expired claimed leases are safe to retry; expired request_started leases enter manual reconciliation.';
COMMENT ON FUNCTION public.start_customer_enquiry_zoho_create(uuid, uuid) IS
  'Durably marks a fenced claim request_started immediately before the external Zoho Lead create call.';
COMMENT ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text) IS
  'Marks a request_started enquiry synced only when the unexpired fencing token matches.';
COMMENT ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz) IS
  'Allows retries before request_started and for explicit Zoho rate-limit rejections; uncertain post-start outcomes enter reconciliation_required.';
COMMENT ON FUNCTION public.resolve_customer_enquiry_zoho_reconciliation(uuid, text, text, text, text) IS
  'Postgres-owner-only manual resolution after Zoho inspection: confirm an existing Lead or explicitly authorize a safe retry.';

NOTIFY pgrst, 'reload schema';
COMMIT;

-- END INLINE MIGRATION: 20261211010000_zoho_crm_sync.sql

-- BEGIN INLINE MIGRATION: 20261218010000_zoho_automatic_sync.sql
-- Opt-in automatic Zoho synchronization, immutable activation boundary,
-- and encrypted cross-invocation OAuth token cache.
BEGIN;

ALTER TABLE public.customer_enquiries
  ADD COLUMN crm_auto_sync_eligible boolean NOT NULL DEFAULT false;

CREATE TABLE customer_enquiry_private.zoho_crm_auto_sync_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  activated_at timestamptz,
  enabled boolean NOT NULL DEFAULT false
);

INSERT INTO customer_enquiry_private.zoho_crm_auto_sync_control (singleton)
VALUES (true);

ALTER TABLE customer_enquiry_private.zoho_crm_auto_sync_control ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_enquiry_private.zoho_crm_auto_sync_control
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION customer_enquiry_private.keep_customer_enquiry_zoho_activation_boundary()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
BEGIN
  IF OLD.activated_at IS NOT NULL AND NEW.activated_at IS DISTINCT FROM OLD.activated_at THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Zoho activation boundary is immutable.';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION customer_enquiry_private.keep_customer_enquiry_zoho_activation_boundary()
  OWNER TO postgres;
REVOKE ALL ON FUNCTION customer_enquiry_private.keep_customer_enquiry_zoho_activation_boundary()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER zoho_crm_auto_sync_activation_boundary_immutable
BEFORE UPDATE ON customer_enquiry_private.zoho_crm_auto_sync_control
FOR EACH ROW
EXECUTE FUNCTION customer_enquiry_private.keep_customer_enquiry_zoho_activation_boundary();

CREATE FUNCTION customer_enquiry_private.mark_customer_enquiry_auto_sync_eligible()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
BEGIN
  NEW.crm_auto_sync_eligible := EXISTS (
    SELECT 1
    FROM customer_enquiry_private.zoho_crm_auto_sync_control
    WHERE singleton
      AND activated_at IS NOT NULL
      AND clock_timestamp() >= activated_at
  );
  RETURN NEW;
END;
$function$;

ALTER FUNCTION customer_enquiry_private.mark_customer_enquiry_auto_sync_eligible()
  OWNER TO postgres;
REVOKE ALL ON FUNCTION customer_enquiry_private.mark_customer_enquiry_auto_sync_eligible()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER customer_enquiries_zoho_auto_eligibility
BEFORE INSERT ON public.customer_enquiries
FOR EACH ROW
EXECUTE FUNCTION customer_enquiry_private.mark_customer_enquiry_auto_sync_eligible();

CREATE FUNCTION public.get_customer_enquiry_zoho_auto_sync_boundary()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
  SELECT CASE WHEN enabled THEN activated_at ELSE NULL END
  FROM customer_enquiry_private.zoho_crm_auto_sync_control
  WHERE singleton;
$function$;

ALTER FUNCTION public.get_customer_enquiry_zoho_auto_sync_boundary() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_customer_enquiry_zoho_auto_sync_boundary()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_customer_enquiry_zoho_auto_sync_boundary()
  TO service_role;

CREATE TABLE customer_enquiry_private.zoho_access_token_cache (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  encrypted_access_token text,
  expires_at timestamptz,
  refresh_claim_token uuid,
  refresh_claimed_until timestamptz,
  CHECK ((encrypted_access_token IS NULL) = (expires_at IS NULL)),
  CHECK ((refresh_claim_token IS NULL) = (refresh_claimed_until IS NULL))
);

INSERT INTO customer_enquiry_private.zoho_access_token_cache (singleton)
VALUES (true);

ALTER TABLE customer_enquiry_private.zoho_access_token_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_enquiry_private.zoho_access_token_cache
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.acquire_customer_enquiry_zoho_token_refresh(p_claim_token uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
DECLARE
  v_cache customer_enquiry_private.zoho_access_token_cache%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_claim_token IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho token refresh claim.';
  END IF;

  SELECT * INTO v_cache
  FROM customer_enquiry_private.zoho_access_token_cache
  WHERE singleton
  FOR UPDATE;

  IF v_cache.encrypted_access_token IS NOT NULL
    AND v_cache.expires_at > v_now + interval '120 seconds' THEN
    RETURN jsonb_build_object(
      'state', 'cached',
      'encryptedToken', v_cache.encrypted_access_token,
      'expiresAt', v_cache.expires_at
    );
  END IF;

  IF v_cache.refresh_claimed_until > v_now THEN
    RETURN jsonb_build_object('state', 'waiting');
  END IF;

  UPDATE customer_enquiry_private.zoho_access_token_cache
  SET refresh_claim_token = p_claim_token,
      refresh_claimed_until = v_now + interval '30 seconds'
  WHERE singleton;
  RETURN jsonb_build_object('state', 'acquired');
END;
$function$;

CREATE FUNCTION public.save_customer_enquiry_zoho_access_token(
  p_claim_token uuid,
  p_encrypted_access_token text,
  p_expires_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_claim_token IS NULL
    OR p_encrypted_access_token IS NULL
    OR length(p_encrypted_access_token) NOT BETWEEN 1 AND 8192
    OR p_expires_at IS NULL
    OR p_expires_at <= clock_timestamp() + interval '120 seconds'
    OR p_expires_at > clock_timestamp() + interval '24 hours' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho access token cache value.';
  END IF;

  UPDATE customer_enquiry_private.zoho_access_token_cache
  SET encrypted_access_token = p_encrypted_access_token,
      expires_at = p_expires_at,
      refresh_claim_token = NULL,
      refresh_claimed_until = NULL
  WHERE singleton
    AND refresh_claim_token = p_claim_token
    AND refresh_claimed_until > clock_timestamp();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE FUNCTION public.release_customer_enquiry_zoho_token_refresh(p_claim_token uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  UPDATE customer_enquiry_private.zoho_access_token_cache
  SET refresh_claim_token = NULL,
      refresh_claimed_until = NULL
  WHERE singleton
    AND refresh_claim_token = p_claim_token;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE FUNCTION public.invalidate_customer_enquiry_zoho_access_token(p_encrypted_access_token text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, customer_enquiry_private, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  UPDATE customer_enquiry_private.zoho_access_token_cache
  SET encrypted_access_token = NULL,
      expires_at = NULL
  WHERE singleton
    AND encrypted_access_token = p_encrypted_access_token;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

ALTER FUNCTION public.acquire_customer_enquiry_zoho_token_refresh(uuid) OWNER TO postgres;
ALTER FUNCTION public.save_customer_enquiry_zoho_access_token(uuid, text, timestamptz) OWNER TO postgres;
ALTER FUNCTION public.release_customer_enquiry_zoho_token_refresh(uuid) OWNER TO postgres;
ALTER FUNCTION public.invalidate_customer_enquiry_zoho_access_token(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.acquire_customer_enquiry_zoho_token_refresh(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_customer_enquiry_zoho_access_token(uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_customer_enquiry_zoho_token_refresh(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.invalidate_customer_enquiry_zoho_access_token(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_customer_enquiry_zoho_token_refresh(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.save_customer_enquiry_zoho_access_token(uuid, text, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.release_customer_enquiry_zoho_token_refresh(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.invalidate_customer_enquiry_zoho_access_token(text)
  TO service_role;

CREATE INDEX customer_enquiries_zoho_auto_due_idx
  ON public.customer_enquiries (crm_next_attempt_at, created_at)
  WHERE crm_status = 'pending'
    AND crm_sync_state IN ('not_started', 'claimed')
    AND zoho_lead_id IS NULL;

CREATE OR REPLACE FUNCTION public.claim_customer_enquiries_for_zoho(
  p_claim_token uuid,
  p_enquiry_ids uuid[] DEFAULT NULL,
  p_created_after timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 300
)
RETURNS SETOF public.customer_enquiries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_claim_token IS NULL
    OR p_limit IS NULL OR p_limit < 1 OR p_limit > 5
    OR p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 600
    OR (p_enquiry_ids IS NULL AND p_created_after IS NULL)
    OR (p_enquiry_ids IS NOT NULL AND cardinality(p_enquiry_ids) > 25) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho enquiry claim request.';
  END IF;

  IF p_created_after IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM customer_enquiry_private.zoho_crm_auto_sync_control
    WHERE singleton
      AND enabled
      AND activated_at = p_created_after
  ) THEN
    RETURN;
  END IF;

  UPDATE public.customer_enquiries
  SET crm_sync_state = 'not_started',
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE crm_status = 'pending'
    AND crm_sync_state = 'claimed'
    AND crm_claimed_until <= v_now
    AND zoho_lead_id IS NULL
    AND (p_created_after IS NULL OR crm_auto_sync_eligible)
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  UPDATE public.customer_enquiries
  SET crm_status = 'failed',
      last_crm_error = 'zoho_retry_exhausted',
      crm_next_attempt_at = NULL
  WHERE crm_status = 'pending'
    AND crm_sync_state = 'not_started'
    AND crm_attempt_count >= 8
    AND zoho_lead_id IS NULL
    AND (p_created_after IS NULL OR crm_auto_sync_eligible)
    AND NOT (
      crm_attempt_count = 8
      AND crm_manual_retry_count = 1
      AND last_crm_error = 'manual_retry_authorized'
    )
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  UPDATE public.customer_enquiries
  SET crm_status = 'failed',
      crm_sync_state = 'reconciliation_required',
      last_crm_error = 'zoho_response_unconfirmed',
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE crm_sync_state = 'request_started'
    AND crm_claimed_until <= v_now
    AND zoho_lead_id IS NULL
    AND (p_created_after IS NULL OR crm_auto_sync_eligible)
    AND (p_enquiry_ids IS NULL OR id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR created_at >= p_created_after);

  RETURN QUERY
  WITH candidates AS (
    SELECT enquiry.id
    FROM public.customer_enquiries AS enquiry
    WHERE enquiry.crm_status = 'pending'
      AND enquiry.crm_sync_state = 'not_started'
      AND enquiry.zoho_lead_id IS NULL
      AND (p_created_after IS NULL OR enquiry.crm_auto_sync_eligible)
      AND (
        enquiry.crm_attempt_count < 8
        OR (
          enquiry.crm_attempt_count = 8
          AND enquiry.crm_manual_retry_count = 1
          AND enquiry.last_crm_error = 'manual_retry_authorized'
        )
      )
      AND enquiry.crm_next_attempt_at <= v_now
      AND (p_enquiry_ids IS NULL OR enquiry.id = ANY (p_enquiry_ids))
      AND (p_created_after IS NULL OR enquiry.created_at >= p_created_after)
    ORDER BY enquiry.crm_next_attempt_at, enquiry.created_at, enquiry.id
    LIMIT p_limit
    FOR UPDATE OF enquiry SKIP LOCKED
  )
  UPDATE public.customer_enquiries AS enquiry
  SET crm_sync_state = 'claimed',
      crm_claim_token = p_claim_token,
      crm_claimed_until = v_now + make_interval(secs => p_lease_seconds),
      crm_last_attempt_at = v_now,
      crm_attempt_count = enquiry.crm_attempt_count + 1
  FROM candidates
  WHERE enquiry.id = candidates.id
  RETURNING enquiry.*;
END;
$function$;

CREATE OR REPLACE FUNCTION public.start_customer_enquiry_zoho_create(
  p_enquiry_id uuid,
  p_claim_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_enquiry_id IS NULL OR p_claim_token IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho create start request.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_sync_state = 'request_started'
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state = 'claimed'
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp()
    AND zoho_lead_id IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_customer_enquiry_zoho(
  p_enquiry_id uuid,
  p_claim_token uuid,
  p_zoho_lead_id text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
BEGIN
  IF p_enquiry_id IS NULL
    OR p_claim_token IS NULL
    OR p_zoho_lead_id IS NULL
    OR p_zoho_lead_id !~ '^[0-9]{1,32}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho sync completion.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_status = 'synced',
      crm_sync_state = 'synced',
      zoho_lead_id = p_zoho_lead_id,
      last_crm_error = NULL,
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state = 'request_started'
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp()
    AND zoho_lead_id IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fail_customer_enquiry_zoho(
  p_enquiry_id uuid,
  p_claim_token uuid,
  p_error_code text,
  p_permanent boolean,
  p_next_attempt_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_updated integer;
  v_reconciliation boolean;
BEGIN
  IF p_enquiry_id IS NULL
    OR p_claim_token IS NULL
    OR p_error_code IS NULL
    OR p_error_code NOT IN (
      'zoho_auth_failed',
      'zoho_layout_configuration',
      'zoho_invalid_lead_data',
      'zoho_rate_limited',
      'zoho_server_error',
      'zoho_network_error',
      'zoho_response_unconfirmed'
    )
    OR p_permanent IS NULL
    OR (NOT p_permanent AND (
      p_next_attempt_at IS NULL
      OR p_next_attempt_at <= clock_timestamp()
      OR p_next_attempt_at > clock_timestamp() + interval '24 hours'
    ))
    OR (p_error_code = 'zoho_response_unconfirmed' AND NOT p_permanent) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho sync failure update.';
  END IF;

  v_reconciliation := p_error_code = 'zoho_response_unconfirmed';

  UPDATE public.customer_enquiries
  SET crm_status = CASE
        WHEN v_reconciliation OR p_permanent OR crm_attempt_count >= 8 THEN 'failed'
        ELSE 'pending'
      END,
      crm_sync_state = CASE
        WHEN v_reconciliation THEN 'reconciliation_required'
        ELSE 'not_started'
      END,
      last_crm_error = p_error_code,
      crm_next_attempt_at = CASE
        WHEN v_reconciliation OR p_permanent OR crm_attempt_count >= 8 THEN NULL
        ELSE p_next_attempt_at
      END,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_sync_state IN ('claimed', 'request_started')
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp()
    AND zoho_lead_id IS NULL
    AND (
      crm_sync_state = 'claimed'
      OR (
        crm_sync_state = 'request_started'
        AND (
          p_error_code = 'zoho_rate_limited'
          OR (
            p_permanent
            AND p_error_code IN (
              'zoho_auth_failed',
              'zoho_invalid_lead_data',
              'zoho_layout_configuration',
              'zoho_response_unconfirmed'
            )
          )
        )
      )
    );

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

COMMENT ON FUNCTION public.get_customer_enquiry_zoho_auto_sync_boundary() IS
  'Returns the immutable first activation timestamp while enabled; NULL means paused or never activated.';
COMMENT ON FUNCTION public.acquire_customer_enquiry_zoho_token_refresh(uuid) IS
  'Returns an encrypted unexpired token or grants one 30-second refresh lease; cached tokens expire within a 120-second safety margin.';
COMMENT ON FUNCTION public.save_customer_enquiry_zoho_access_token(uuid, text, timestamptz) IS
  'Stores only an application-encrypted Zoho access token for the current refresh lease.';
COMMENT ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer) IS
  'Claims pending enquiries after an optional activation boundary. Existing Zoho Lead IDs are never claimed. Expired claimed leases are safe to retry; expired request_started leases enter manual reconciliation.';

NOTIFY pgrst, 'reload schema';
COMMIT;

-- END INLINE MIGRATION: 20261218010000_zoho_automatic_sync.sql
