-- Zoho CRM synchronization leases, retry scheduling, and server-only worker RPCs.
-- Review against the existing customer_enquiries migration before applying.
BEGIN;

ALTER TABLE public.customer_enquiries
  ADD COLUMN crm_next_attempt_at timestamptz DEFAULT now(),
  ADD COLUMN crm_claim_token uuid,
  ADD COLUMN crm_claimed_until timestamptz,
  ADD COLUMN crm_last_attempt_at timestamptz,
  ADD CONSTRAINT customer_enquiries_crm_lease_pair_check
    CHECK ((crm_claim_token IS NULL) = (crm_claimed_until IS NULL));

CREATE INDEX customer_enquiries_crm_retry_idx
  ON public.customer_enquiries (crm_next_attempt_at, created_at)
  WHERE crm_status = 'pending';

COMMENT ON COLUMN public.customer_enquiries.crm_next_attempt_at IS
  'Earliest retry time; managed only by the server-side Zoho sync worker.';
COMMENT ON COLUMN public.customer_enquiries.crm_claim_token IS
  'Fencing token for the current Zoho sync lease; cleared on completion or release.';
COMMENT ON COLUMN public.customer_enquiries.crm_claimed_until IS
  'Lease expiry so crashed Zoho sync workers can be recovered.';
COMMENT ON COLUMN public.customer_enquiries.crm_last_attempt_at IS
  'Timestamp of the most recently claimed Zoho sync attempt.';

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

  UPDATE public.customer_enquiries AS enquiry
  SET crm_status = 'failed',
      last_crm_error = 'zoho_response_unconfirmed',
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE enquiry.crm_status = 'pending'
    AND enquiry.crm_attempt_count >= 8
    AND (enquiry.crm_claimed_until IS NULL OR enquiry.crm_claimed_until <= v_now)
    AND (p_enquiry_ids IS NULL OR enquiry.id = ANY (p_enquiry_ids))
    AND (p_created_after IS NULL OR enquiry.created_at >= p_created_after);

  RETURN QUERY
  WITH candidates AS (
    SELECT enquiry.id
    FROM public.customer_enquiries AS enquiry
    WHERE enquiry.crm_status = 'pending'
      AND enquiry.crm_attempt_count < 8
      AND enquiry.crm_next_attempt_at <= v_now
      AND (enquiry.crm_claimed_until IS NULL OR enquiry.crm_claimed_until <= v_now)
      AND (p_enquiry_ids IS NULL OR enquiry.id = ANY (p_enquiry_ids))
      AND (p_created_after IS NULL OR enquiry.created_at >= p_created_after)
    ORDER BY enquiry.crm_next_attempt_at, enquiry.created_at, enquiry.id
    LIMIT p_limit
    FOR UPDATE OF enquiry SKIP LOCKED
  )
  UPDATE public.customer_enquiries AS enquiry
  SET crm_claim_token = p_claim_token,
      crm_claimed_until = v_now + make_interval(secs => p_lease_seconds),
      crm_last_attempt_at = v_now,
      crm_attempt_count = enquiry.crm_attempt_count + 1
  FROM candidates
  WHERE enquiry.id = candidates.id
  RETURNING enquiry.*;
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
      zoho_lead_id = p_zoho_lead_id,
      last_crm_error = NULL,
      crm_next_attempt_at = NULL,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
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
    )) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid Zoho sync failure update.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_status = CASE
        WHEN p_permanent OR crm_attempt_count >= 8 THEN 'failed'
        ELSE 'pending'
      END,
      last_crm_error = p_error_code,
      crm_next_attempt_at = CASE
        WHEN p_permanent OR crm_attempt_count >= 8 THEN NULL
        ELSE p_next_attempt_at
      END,
      crm_claim_token = NULL,
      crm_claimed_until = NULL
  WHERE id = p_enquiry_id
    AND crm_status = 'pending'
    AND crm_claim_token = p_claim_token
    AND crm_claimed_until > clock_timestamp();

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$function$;

ALTER FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  OWNER TO postgres;
ALTER FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  OWNER TO postgres;
ALTER FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz)
  TO service_role;

COMMENT ON FUNCTION public.claim_customer_enquiries_for_zoho(uuid, uuid[], timestamptz, integer, integer) IS
  'Claims up to five pending enquiries with row locks and a fencing lease; batch claims require a creation-time cutoff.';
COMMENT ON FUNCTION public.complete_customer_enquiry_zoho(uuid, uuid, text) IS
  'Marks a claimed enquiry synced only when the unexpired fencing token matches.';
COMMENT ON FUNCTION public.fail_customer_enquiry_zoho(uuid, uuid, text, boolean, timestamptz) IS
  'Stores a fixed sanitized error code and schedules a bounded retry or terminal failure.';

NOTIFY pgrst, 'reload schema';
COMMIT;
