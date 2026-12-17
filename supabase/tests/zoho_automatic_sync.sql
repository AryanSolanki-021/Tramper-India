-- Run only against a disposable/local database after applying all migrations.
BEGIN;

DO $test$
DECLARE
  v_boundary timestamptz;
  v_old_id uuid := gen_random_uuid();
  v_new_id uuid := gen_random_uuid();
  v_linked_id uuid := gen_random_uuid();
  v_paused_id uuid := gen_random_uuid();
  v_claim_token uuid := gen_random_uuid();
  v_token_claim uuid := gen_random_uuid();
  v_other_token_claim uuid := gen_random_uuid();
  v_token_result jsonb;
  v_boundary_immutable boolean := false;
BEGIN
  UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
  SET activated_at = NULL, enabled = false
  WHERE singleton;
  IF public.get_customer_enquiry_zoho_auto_sync_boundary() IS NOT NULL THEN
    RAISE EXCEPTION 'Automatic synchronization must default to disabled.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, created_at,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_old_id, 'Synthetic pre-activation enquiry', '+919876543210', 'contact_page',
    clock_timestamp() - interval '1 second', repeat('a', 64), repeat('b', 64)
  );

  v_boundary := clock_timestamp();
  UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
  SET activated_at = v_boundary, enabled = true
  WHERE singleton;
  IF public.get_customer_enquiry_zoho_auto_sync_boundary() IS DISTINCT FROM v_boundary THEN
    RAISE EXCEPTION 'The activation boundary was not returned.';
  END IF;
  IF has_table_privilege('service_role',
      'customer_enquiry_private.zoho_crm_auto_sync_control', 'SELECT')
    OR has_table_privilege('service_role',
      'customer_enquiry_private.zoho_crm_auto_sync_control', 'UPDATE')
    OR has_function_privilege('anon',
      'public.get_customer_enquiry_zoho_auto_sync_boundary()', 'EXECUTE')
    OR has_function_privilege('authenticated',
      'public.get_customer_enquiry_zoho_auto_sync_boundary()', 'EXECUTE')
    OR NOT has_function_privilege('service_role',
      'public.get_customer_enquiry_zoho_auto_sync_boundary()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Automatic sync configuration is not restricted to the service RPC.';
  END IF;
  IF has_function_privilege('service_role',
      'customer_enquiry_private.mark_customer_enquiry_auto_sync_eligible()', 'EXECUTE')
    OR NOT EXISTS (
      SELECT 1
      FROM pg_proc AS procedure
      JOIN pg_roles AS owner ON owner.oid = procedure.proowner
      WHERE procedure.oid =
        'public.get_customer_enquiry_zoho_auto_sync_boundary()'::regprocedure
        AND procedure.prosecdef
        AND owner.rolname = 'postgres'
        AND procedure.proconfig @>
          ARRAY['search_path=pg_catalog, customer_enquiry_private, pg_temp']
    ) THEN
    RAISE EXCEPTION 'Automatic sync boundary functions have unsafe execution privileges.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, created_at,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_new_id, 'Synthetic post-activation enquiry', '+919876543211', 'contact_page',
    v_boundary + interval '1 second', repeat('c', 64), repeat('d', 64)
  ), (
    v_linked_id, 'Synthetic existing-lead enquiry', '+919876543212', 'contact_page',
    v_boundary + interval '2 seconds', repeat('e', 64), repeat('f', 64)
  );

  UPDATE public.customer_enquiries
  SET zoho_lead_id = '5712345678901234567'
  WHERE id = v_linked_id;

  UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
  SET enabled = false
  WHERE singleton;
  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, created_at,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_paused_id, 'Synthetic enquiry submitted during pause', '+919876543213', 'contact_page',
    v_boundary + interval '3 seconds', repeat('1', 64), repeat('2', 64)
  );

  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_claim_token, NULL, v_boundary, 5, 30
  );
  IF EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id IN (v_new_id, v_paused_id)
      AND (crm_sync_state <> 'not_started' OR crm_attempt_count <> 0)
  ) THEN
    RAISE EXCEPTION 'A paused automatic sync claimed an enquiry.';
  END IF;
  IF (SELECT crm_auto_sync_eligible FROM public.customer_enquiries WHERE id = v_paused_id)
    IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'An enquiry submitted during the pause was not retained for recovery.';
  END IF;

  UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
  SET enabled = true
  WHERE singleton;
  IF public.get_customer_enquiry_zoho_auto_sync_boundary() IS DISTINCT FROM v_boundary THEN
    RAISE EXCEPTION 'Re-enabling changed the original activation boundary.';
  END IF;
  BEGIN
    UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
    SET activated_at = v_boundary + interval '1 second'
    WHERE singleton;
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_boundary_immutable := true;
  END;
  IF NOT v_boundary_immutable THEN
    RAISE EXCEPTION 'An established activation boundary could be changed.';
  END IF;

  IF has_table_privilege('service_role',
      'customer_enquiry_private.zoho_access_token_cache', 'SELECT')
    OR has_table_privilege('service_role',
      'customer_enquiry_private.zoho_access_token_cache', 'UPDATE')
    OR has_function_privilege('anon',
      'public.acquire_customer_enquiry_zoho_token_refresh(uuid)', 'EXECUTE')
    OR has_function_privilege('authenticated',
      'public.acquire_customer_enquiry_zoho_token_refresh(uuid)', 'EXECUTE')
    OR NOT has_function_privilege('service_role',
      'public.acquire_customer_enquiry_zoho_token_refresh(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'The encrypted token cache is not protected by service-only RPCs.';
  END IF;

  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_claim_token, NULL, v_boundary, 5, 30
  );
  IF EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id IN (v_new_id, v_paused_id)
      AND (crm_status <> 'pending' OR crm_sync_state <> 'claimed' OR crm_attempt_count <> 1)
  ) THEN
    RAISE EXCEPTION 'Eligible pending enquiries were not recovered after re-enabling.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id IN (v_old_id, v_linked_id)
      AND (crm_sync_state <> 'not_started' OR crm_attempt_count <> 0)
  ) THEN
    RAISE EXCEPTION 'A historical or already-linked enquiry was claimed.';
  END IF;

  SELECT public.acquire_customer_enquiry_zoho_token_refresh(v_token_claim)
  INTO v_token_result;
  IF v_token_result ->> 'state' <> 'acquired' THEN
    RAISE EXCEPTION 'The first token refresh claimant did not acquire the lease.';
  END IF;
  SELECT public.acquire_customer_enquiry_zoho_token_refresh(v_other_token_claim)
  INTO v_token_result;
  IF v_token_result ->> 'state' <> 'waiting' THEN
    RAISE EXCEPTION 'A concurrent token refresh claimant was not throttled.';
  END IF;
  IF NOT public.save_customer_enquiry_zoho_access_token(
    v_token_claim, 'synthetic-encrypted-token', clock_timestamp() + interval '1 hour'
  ) THEN
    RAISE EXCEPTION 'The token lease owner could not save the cache.';
  END IF;
  SELECT public.acquire_customer_enquiry_zoho_token_refresh(v_other_token_claim)
  INTO v_token_result;
  IF v_token_result ->> 'state' <> 'cached'
    OR v_token_result ->> 'encryptedToken' <> 'synthetic-encrypted-token' THEN
    RAISE EXCEPTION 'A valid cached token was not reused.';
  END IF;
  UPDATE customer_enquiry_private.zoho_access_token_cache
  SET expires_at = clock_timestamp() + interval '60 seconds'
  WHERE singleton;
  SELECT public.acquire_customer_enquiry_zoho_token_refresh(v_other_token_claim)
  INTO v_token_result;
  IF v_token_result ->> 'state' <> 'acquired' THEN
    RAISE EXCEPTION 'A token inside the expiry safety margin was incorrectly reused.';
  END IF;
END
$test$;

ROLLBACK;
