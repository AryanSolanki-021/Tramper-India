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
