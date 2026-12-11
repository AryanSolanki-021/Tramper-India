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
