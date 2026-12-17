-- SQL Editor verification for a disposable Supabase cloud project.
-- Run only after 01_setup.sql completes. Each test section reports PASS on
-- success and raises a visible SQL error on failure. Synthetic data is rolled
-- back by the source test transactions; no Zoho API or credentials are used.


-- Existing enquiry-security and Zoho lifecycle integration tests.
-- Run only against a disposable/local database after reviewing and applying the migration.
DO $test$
DECLARE
  v_rls_enabled boolean;
  v_admin_select_policy boolean;
  v_rate_limit_is_secure_definer boolean;
  v_rate_limit_owner text;
  v_rate_limit_search_path text[];
  v_zoho_function record;
  v_zoho_function_count integer := 0;
  v_manual_reconciliation_function oid;
  v_manual_is_secure_definer boolean;
  v_manual_owner text;
  v_manual_search_path text[];
  v_audit_table regclass;
  v_audit_rls_enabled boolean;
BEGIN
  SELECT relrowsecurity
  INTO v_rls_enabled
  FROM pg_class
  WHERE oid = 'public.customer_enquiries'::regclass;

  IF v_rls_enabled IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'RLS must be enabled on customer_enquiries.';
  END IF;

  IF has_table_privilege('anon', 'public.customer_enquiries', 'SELECT')
    OR has_table_privilege('anon', 'public.customer_enquiries', 'INSERT')
    OR has_table_privilege('anon', 'public.customer_enquiries', 'UPDATE')
    OR has_table_privilege('anon', 'public.customer_enquiries', 'DELETE') THEN
    RAISE EXCEPTION 'Anonymous role has a direct privilege on customer_enquiries.';
  END IF;

  IF has_table_privilege('authenticated', 'public.customer_enquiries', 'INSERT')
    OR has_table_privilege('authenticated', 'public.customer_enquiries', 'UPDATE')
    OR has_table_privilege('authenticated', 'public.customer_enquiries', 'DELETE') THEN
    RAISE EXCEPTION 'Authenticated users must not write or delete customer enquiries directly.';
  END IF;

  IF NOT has_table_privilege('authenticated', 'public.customer_enquiries', 'SELECT') THEN
    RAISE EXCEPTION 'The authorized administrator SELECT grant is missing.';
  END IF;

  IF has_table_privilege('service_role', 'public.customer_enquiries', 'UPDATE')
    OR has_table_privilege('service_role', 'public.customer_enquiries', 'DELETE') THEN
    RAISE EXCEPTION 'The service role must not directly update or delete customer enquiries.';
  END IF;

  IF has_column_privilege('service_role', 'public.customer_enquiries', 'crm_status', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'zoho_lead_id', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_attempt_count', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'last_crm_error', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_claim_token', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_claimed_until', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_next_attempt_at', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_sync_state', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_auto_sync_eligible', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_last_attempt_at', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_manual_retry_count', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_reconciliation_resolved_at', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_reconciliation_resolution', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_reconciliation_note', 'UPDATE')
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_reconciliation_operator', 'UPDATE') THEN
    RAISE EXCEPTION 'CRM state must be changed only through the server-side worker RPCs.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'customer_enquiries'
      AND policyname = 'Administrators can read customer enquiries'
      AND cmd = 'SELECT'
      AND qual LIKE '%admin_users%'
  )
  INTO v_admin_select_policy;

  IF NOT v_admin_select_policy THEN
    RAISE EXCEPTION 'Customer enquiry reads must be protected by the administrator membership policy.';
  END IF;

  IF has_function_privilege('anon', 'public.consume_customer_enquiry_rate_limit(text)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.consume_customer_enquiry_rate_limit(text)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.consume_customer_enquiry_rate_limit(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'The rate-limit RPC must be executable only by the server-side service role.';
  END IF;

  SELECT procedure.prosecdef, owner.rolname, procedure.proconfig
  INTO v_rate_limit_is_secure_definer, v_rate_limit_owner, v_rate_limit_search_path
  FROM pg_proc AS procedure
  JOIN pg_roles AS owner ON owner.oid = procedure.proowner
  WHERE procedure.oid = 'public.consume_customer_enquiry_rate_limit(text)'::regprocedure;

  IF v_rate_limit_is_secure_definer IS DISTINCT FROM true
    OR v_rate_limit_owner IS DISTINCT FROM 'postgres'
    OR NOT (v_rate_limit_search_path @> ARRAY['search_path=pg_catalog, customer_enquiry_private, pg_temp']) THEN
    RAISE EXCEPTION 'The rate-limit SECURITY DEFINER owner or fixed search_path differs from the reviewed configuration.';
  END IF;

  IF has_schema_privilege('anon', 'customer_enquiry_private', 'USAGE')
    OR has_schema_privilege('authenticated', 'customer_enquiry_private', 'USAGE')
    OR has_schema_privilege('service_role', 'customer_enquiry_private', 'USAGE') THEN
    RAISE EXCEPTION 'The private rate-limit schema must not be directly accessible to API roles.';
  END IF;

  v_audit_table := 'customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit'::regclass;
  SELECT relrowsecurity INTO v_audit_rls_enabled
  FROM pg_class
  WHERE oid = v_audit_table;
  IF v_audit_rls_enabled IS DISTINCT FROM true
    OR has_table_privilege('anon', v_audit_table, 'SELECT')
    OR has_table_privilege('anon', v_audit_table, 'INSERT')
    OR has_table_privilege('anon', v_audit_table, 'UPDATE')
    OR has_table_privilege('anon', v_audit_table, 'DELETE')
    OR has_table_privilege('authenticated', v_audit_table, 'SELECT')
    OR has_table_privilege('authenticated', v_audit_table, 'INSERT')
    OR has_table_privilege('authenticated', v_audit_table, 'UPDATE')
    OR has_table_privilege('authenticated', v_audit_table, 'DELETE')
    OR has_table_privilege('service_role', v_audit_table, 'SELECT')
    OR has_table_privilege('service_role', v_audit_table, 'INSERT')
    OR has_table_privilege('service_role', v_audit_table, 'UPDATE')
    OR has_table_privilege('service_role', v_audit_table, 'DELETE') THEN
    RAISE EXCEPTION 'The Zoho reconciliation audit table must remain private to API roles.';
  END IF;

  FOR v_zoho_function IN
    SELECT procedure.oid, procedure.prosecdef, owner.rolname AS owner_name, procedure.proconfig
    FROM pg_proc AS procedure
    JOIN pg_roles AS owner ON owner.oid = procedure.proowner
    WHERE procedure.oid IN (
      'public.claim_customer_enquiries_for_zoho(uuid,uuid[],timestamp with time zone,integer,integer)'::regprocedure,
      'public.start_customer_enquiry_zoho_create(uuid,uuid)'::regprocedure,
      'public.complete_customer_enquiry_zoho(uuid,uuid,text)'::regprocedure,
      'public.fail_customer_enquiry_zoho(uuid,uuid,text,boolean,timestamp with time zone)'::regprocedure
    )
  LOOP
    v_zoho_function_count := v_zoho_function_count + 1;
    IF v_zoho_function.prosecdef IS DISTINCT FROM true
      OR v_zoho_function.owner_name IS DISTINCT FROM 'postgres'
      OR NOT (v_zoho_function.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
      OR has_function_privilege('anon', v_zoho_function.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', v_zoho_function.oid, 'EXECUTE')
      OR NOT has_function_privilege('service_role', v_zoho_function.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'A Zoho worker RPC has unsafe ownership, search_path, or execution grants.';
    END IF;
  END LOOP;

  IF v_zoho_function_count <> 4 THEN
    RAISE EXCEPTION 'All four reviewed Zoho worker RPCs must exist.';
  END IF;

  v_manual_reconciliation_function :=
    'public.resolve_customer_enquiry_zoho_reconciliation(uuid,text,text,text,text)'::regprocedure;
  IF has_function_privilege('anon', v_manual_reconciliation_function, 'EXECUTE')
    OR has_function_privilege('authenticated', v_manual_reconciliation_function, 'EXECUTE')
    OR has_function_privilege('service_role', v_manual_reconciliation_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Manual Zoho reconciliation must remain restricted to a database operator.';
  END IF;
  SELECT procedure.prosecdef, owner.rolname, procedure.proconfig
  INTO v_manual_is_secure_definer, v_manual_owner, v_manual_search_path
  FROM pg_proc AS procedure
  JOIN pg_roles AS owner ON owner.oid = procedure.proowner
  WHERE procedure.oid = v_manual_reconciliation_function;
  IF v_manual_is_secure_definer IS DISTINCT FROM true
    OR v_manual_owner IS DISTINCT FROM 'postgres'
    OR NOT (v_manual_search_path @> ARRAY['search_path=pg_catalog, pg_temp']) THEN
    RAISE EXCEPTION 'Manual reconciliation must be a postgres-owned SECURITY DEFINER RPC with a fixed search_path.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_views
    WHERE schemaname = 'public'
      AND definition ILIKE '%customer_enquiries%'
  ) THEN
    RAISE EXCEPTION 'A public view must not expose customer enquiry records.';
  END IF;
END
$test$;

BEGIN;
SELECT set_config('test.customer_enquiry_fixture_id', gen_random_uuid()::text, true);
SELECT set_config('test.customer_enquiry_non_admin_id', gen_random_uuid()::text, true);

INSERT INTO public.customer_enquiries (
  id,
  full_name,
  mobile_number,
  enquiry_source,
  idempotency_key_hash,
  request_fingerprint
)
VALUES (
  current_setting('test.customer_enquiry_fixture_id')::uuid,
  'Synthetic RLS check',
  '+919876543210',
  'contact_page',
  repeat('a', 64),
  repeat('b', 64)
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', current_setting('test.customer_enquiry_non_admin_id'), true);

DO $rls_test$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.customer_enquiries
    WHERE id = current_setting('test.customer_enquiry_fixture_id')::uuid
  ) THEN
    RAISE EXCEPTION 'A non-administrator authenticated user can read a customer enquiry.';
  END IF;
END
$rls_test$;

ROLLBACK;

-- Exercise the durable claim/start/expiry and operator-resolution transitions
-- with a synthetic record. This transaction always rolls back.
BEGIN;
DO $zoho_state_test$
DECLARE
  v_enquiry_id uuid := gen_random_uuid();
  v_failure_enquiry_id uuid := gen_random_uuid();
  v_retryable_rate_limit_enquiry_id uuid := gen_random_uuid();
  v_rate_limit_enquiry_id uuid := gen_random_uuid();
  v_ninth_rate_limit_enquiry_id uuid := gen_random_uuid();
  v_mid_retry_enquiry_id uuid := gen_random_uuid();
  v_retry_enquiry_id uuid := gen_random_uuid();
  v_first_token uuid := gen_random_uuid();
  v_second_token uuid := gen_random_uuid();
  v_failure_first_token uuid := gen_random_uuid();
  v_failure_second_token uuid := gen_random_uuid();
  v_retryable_rate_limit_token uuid := gen_random_uuid();
  v_rate_limit_token uuid := gen_random_uuid();
  v_ninth_rate_limit_token uuid := gen_random_uuid();
  v_mid_retry_token uuid := gen_random_uuid();
  v_retry_token uuid := gen_random_uuid();
  v_lead_id text := '5712345678901234567';
  v_result boolean;
  v_state text;
  v_status text;
  v_future_retry timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_enquiry_id, 'Synthetic Zoho lifecycle test', '+919876543210', 'contact_page',
    repeat('c', 64), repeat('d', 64)
  );

  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_first_token, ARRAY[v_enquiry_id], NULL, 1, 30
  );
  UPDATE public.customer_enquiries
  SET crm_claimed_until = clock_timestamp() - interval '1 second'
  WHERE id = v_enquiry_id;

  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_second_token, ARRAY[v_enquiry_id], NULL, 1, 30
  );
  IF NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_enquiry_id AND crm_sync_state = 'claimed'
      AND crm_claim_token = v_second_token
  ) THEN
    RAISE EXCEPTION 'An expired pre-create claim was not safely reclaimed.';
  END IF;

  SELECT public.start_customer_enquiry_zoho_create(v_enquiry_id, v_second_token)
  INTO v_result;
  IF v_result IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'The fenced request_started transition failed.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_claimed_until = clock_timestamp() - interval '1 second'
  WHERE id = v_enquiry_id;
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    gen_random_uuid(), ARRAY[v_enquiry_id], NULL, 1, 30
  );
  SELECT crm_sync_state, crm_status
  INTO v_state, v_status
  FROM public.customer_enquiries
  WHERE id = v_enquiry_id;
  IF v_state IS DISTINCT FROM 'reconciliation_required'
    OR v_status IS DISTINCT FROM 'failed' THEN
    RAISE EXCEPTION 'An expired request_started lease was not held for reconciliation.';
  END IF;

  SELECT public.resolve_customer_enquiry_zoho_reconciliation(
    v_enquiry_id,
    'confirmed_synced',
    'synthetic-test-operator',
    'Synthetic Zoho lead located by exact enquiry UUID.',
    v_lead_id
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_enquiry_id
      AND crm_status = 'synced'
      AND crm_sync_state = 'synced'
      AND zoho_lead_id = v_lead_id
      AND crm_reconciliation_resolution = 'confirmed_synced'
  ) THEN
    RAISE EXCEPTION 'Manual confirmation did not safely complete the sync.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_failure_enquiry_id, 'Synthetic Zoho failure test', '+919876543212', 'contact_page',
    repeat('1', 64), repeat('2', 64)
  );
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_failure_first_token, ARRAY[v_failure_enquiry_id], NULL, 1, 30
  );
  SELECT public.fail_customer_enquiry_zoho(
    v_failure_enquiry_id,
    v_failure_first_token,
    'zoho_network_error',
    false,
    v_future_retry
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_failure_enquiry_id
      AND crm_status = 'pending'
      AND crm_sync_state = 'not_started'
  ) THEN
    RAISE EXCEPTION 'A pre-create transient failure was not retryable.';
  END IF;

  UPDATE public.customer_enquiries
  SET crm_next_attempt_at = clock_timestamp()
  WHERE id = v_failure_enquiry_id;
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_failure_second_token, ARRAY[v_failure_enquiry_id], NULL, 1, 30
  );
  PERFORM public.start_customer_enquiry_zoho_create(
    v_failure_enquiry_id, v_failure_second_token
  );
  SELECT public.fail_customer_enquiry_zoho(
    v_failure_enquiry_id,
    v_failure_second_token,
    'zoho_network_error',
    false,
    clock_timestamp() + interval '30 seconds'
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM false OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_failure_enquiry_id
      AND crm_status = 'pending'
      AND crm_sync_state = 'request_started'
      AND crm_claim_token = v_failure_second_token
  ) THEN
    RAISE EXCEPTION 'An uncertain post-start network failure was released for retry.';
  END IF;
  SELECT public.fail_customer_enquiry_zoho(
    v_failure_enquiry_id,
    v_failure_second_token,
    'zoho_response_unconfirmed',
    true,
    NULL
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_failure_enquiry_id
      AND crm_status = 'failed'
      AND crm_sync_state = 'reconciliation_required'
  ) THEN
    RAISE EXCEPTION 'An uncertain post-start outcome did not enter reconciliation.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_retryable_rate_limit_enquiry_id, 'Synthetic Zoho retryable rate-limit test',
    '+919876543220', 'contact_page', repeat('b', 64), repeat('c', 64)
  );
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_retryable_rate_limit_token, ARRAY[v_retryable_rate_limit_enquiry_id], NULL, 1, 30
  );
  PERFORM public.start_customer_enquiry_zoho_create(
    v_retryable_rate_limit_enquiry_id, v_retryable_rate_limit_token
  );
  SELECT public.fail_customer_enquiry_zoho(
    v_retryable_rate_limit_enquiry_id,
    v_retryable_rate_limit_token,
    'zoho_rate_limited',
    false,
    v_future_retry
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_retryable_rate_limit_enquiry_id
      AND crm_status = 'pending'
      AND crm_sync_state = 'not_started'
      AND crm_attempt_count = 1
      AND crm_next_attempt_at = v_future_retry
      AND last_crm_error = 'zoho_rate_limited'
  ) THEN
    RAISE EXCEPTION 'A definitive post-start rate-limit rejection was not retryable below the limit.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, crm_attempt_count,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_rate_limit_enquiry_id, 'Synthetic Zoho rate-limit test', '+919876543214', 'contact_page', 7,
    repeat('5', 64), repeat('6', 64)
  );
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_rate_limit_token, ARRAY[v_rate_limit_enquiry_id], NULL, 1, 30
  );
  PERFORM public.start_customer_enquiry_zoho_create(
    v_rate_limit_enquiry_id, v_rate_limit_token
  );
  SELECT public.fail_customer_enquiry_zoho(
    v_rate_limit_enquiry_id,
    v_rate_limit_token,
    'zoho_rate_limited',
    true,
    NULL
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_rate_limit_enquiry_id
      AND crm_status = 'failed'
      AND crm_sync_state = 'not_started'
      AND crm_attempt_count = 8
      AND crm_next_attempt_at IS NULL
      AND last_crm_error = 'zoho_rate_limited'
  ) THEN
    RAISE EXCEPTION 'The exhausted eighth rate-limit attempt was not terminal.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, crm_status,
    crm_attempt_count, crm_manual_retry_count, last_crm_error, crm_sync_state,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_ninth_rate_limit_enquiry_id, 'Synthetic authorized ninth rate-limit test',
    '+919876543219', 'contact_page', 'failed', 8, 1, 'zoho_response_unconfirmed',
    'reconciliation_required', repeat('9', 64), repeat('a', 64)
  );
  PERFORM public.resolve_customer_enquiry_zoho_reconciliation(
    v_ninth_rate_limit_enquiry_id,
    'retry_authorized',
    'synthetic-test-operator',
    'No matching Lead found after searching the enquiry UUID.'
  );
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_ninth_rate_limit_token, ARRAY[v_ninth_rate_limit_enquiry_id], NULL, 1, 30
  );
  PERFORM public.start_customer_enquiry_zoho_create(
    v_ninth_rate_limit_enquiry_id, v_ninth_rate_limit_token
  );
  SELECT public.fail_customer_enquiry_zoho(
    v_ninth_rate_limit_enquiry_id,
    v_ninth_rate_limit_token,
    'zoho_rate_limited',
    true,
    NULL
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_ninth_rate_limit_enquiry_id
      AND crm_status = 'failed'
      AND crm_sync_state = 'not_started'
      AND crm_attempt_count = 9
      AND crm_manual_retry_count = 1
      AND crm_next_attempt_at IS NULL
      AND last_crm_error = 'zoho_rate_limited'
  ) THEN
    RAISE EXCEPTION 'The one authorized ninth rate-limit attempt was not terminal.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, crm_status,
    crm_attempt_count, last_crm_error, crm_sync_state,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_mid_retry_enquiry_id, 'Synthetic Zoho mid-budget retry test', '+919876543215',
    'contact_page', 'failed', 3, 'zoho_response_unconfirmed',
    'reconciliation_required', repeat('7', 64), repeat('8', 64)
  );
  SELECT public.resolve_customer_enquiry_zoho_reconciliation(
    v_mid_retry_enquiry_id,
    'retry_authorized',
    'synthetic-test-operator',
    'Authorize one retry at attempt three after manual inspection.'
  )
  INTO v_result;
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_mid_retry_token, ARRAY[v_mid_retry_enquiry_id], NULL, 1, 30
  );
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_mid_retry_enquiry_id
      AND crm_status = 'pending'
      AND crm_sync_state = 'claimed'
      AND crm_attempt_count = 4
      AND crm_manual_retry_count = 1
  ) THEN
    RAISE EXCEPTION 'Manual retry authorization at attempt three was not counted.';
  END IF;
  PERFORM public.start_customer_enquiry_zoho_create(
    v_mid_retry_enquiry_id, v_mid_retry_token
  );
  PERFORM public.fail_customer_enquiry_zoho(
    v_mid_retry_enquiry_id, v_mid_retry_token, 'zoho_response_unconfirmed', true, NULL
  );
  SELECT public.resolve_customer_enquiry_zoho_reconciliation(
    v_mid_retry_enquiry_id,
    'retry_authorized',
    'synthetic-test-operator',
    'A second operator retry must be denied at any attempt count.'
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM false
    OR (SELECT count(*) FROM customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit
        WHERE enquiry_id = v_mid_retry_enquiry_id) <> 1 THEN
    RAISE EXCEPTION 'A second retry authorization at attempt three was not rejected.';
  END IF;

  INSERT INTO public.customer_enquiries (
    id, full_name, mobile_number, enquiry_source, crm_status,
    crm_attempt_count, last_crm_error, crm_sync_state,
    idempotency_key_hash, request_fingerprint
  )
  VALUES (
    v_retry_enquiry_id, 'Synthetic Zoho retry test', '+919876543211', 'contact_page',
    'failed', 8, 'zoho_response_unconfirmed', 'reconciliation_required',
    repeat('e', 64), repeat('f', 64)
  );
  SELECT public.resolve_customer_enquiry_zoho_reconciliation(
    v_retry_enquiry_id,
    'retry_authorized',
    'synthetic-test-operator',
    'Searched by exact UUID; no Zoho Lead was found.'
  )
  INTO v_result;
  PERFORM 1
  FROM public.claim_customer_enquiries_for_zoho(
    v_retry_token, ARRAY[v_retry_enquiry_id], NULL, 1, 30
  );
  IF v_result IS DISTINCT FROM true OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id = v_retry_enquiry_id
      AND crm_status = 'pending'
      AND crm_sync_state = 'claimed'
      AND crm_attempt_count = 9
      AND crm_manual_retry_count = 1
      AND crm_reconciliation_resolution = 'retry_authorized'
      AND crm_reconciliation_operator = 'synthetic-test-operator'
  ) THEN
    RAISE EXCEPTION 'One audited retry beyond the normal attempt limit was not claimable.';
  END IF;

  PERFORM public.start_customer_enquiry_zoho_create(v_retry_enquiry_id, v_retry_token);
  PERFORM public.fail_customer_enquiry_zoho(
    v_retry_enquiry_id, v_retry_token, 'zoho_response_unconfirmed', true, NULL
  );
  SELECT public.resolve_customer_enquiry_zoho_reconciliation(
    v_retry_enquiry_id,
    'retry_authorized',
    'synthetic-test-operator',
    'A second retry must be rejected by the lifetime cap.'
  )
  INTO v_result;
  IF v_result IS DISTINCT FROM false
    OR (SELECT count(*) FROM customer_enquiry_private.customer_enquiry_zoho_reconciliation_audit
        WHERE enquiry_id = v_retry_enquiry_id) <> 1 THEN
    RAISE EXCEPTION 'The manual retry cap or append-only audit trail failed.';
  END IF;
END
$zoho_state_test$;
ROLLBACK;

SELECT 'PASS: customer enquiry security and sync lifecycle tests' AS test_result;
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

SELECT 'PASS: Zoho automatic activation, pause/resume, historical exclusion, duplicate prevention, token lease, and permissions tests' AS test_result;
