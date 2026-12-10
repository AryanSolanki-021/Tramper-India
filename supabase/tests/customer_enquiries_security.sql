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
    OR has_column_privilege('service_role', 'public.customer_enquiries', 'crm_next_attempt_at', 'UPDATE') THEN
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

  FOR v_zoho_function IN
    SELECT procedure.oid, procedure.prosecdef, owner.rolname AS owner_name, procedure.proconfig
    FROM pg_proc AS procedure
    JOIN pg_roles AS owner ON owner.oid = procedure.proowner
    WHERE procedure.oid IN (
      'public.claim_customer_enquiries_for_zoho(uuid,uuid[],timestamp with time zone,integer,integer)'::regprocedure,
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

  IF v_zoho_function_count <> 3 THEN
    RAISE EXCEPTION 'All three reviewed Zoho worker RPCs must exist.';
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
