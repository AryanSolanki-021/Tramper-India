-- tramper-india-testing ONLY. Run the entire file in one SQL Editor request
-- as postgres after the package prerequisites and fixed-departure migration.
-- All writes below are synthetic and rolled back. No calls to Zoho.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $test$
DECLARE
  admin_id uuid := gen_random_uuid();
  dest_id uuid;
  pkg uuid;
  batch_id_test uuid;
  enquiry uuid;
  package_updated_at timestamptz;
  saved jsonb;
  result_json jsonb;
  payload jsonb;
  first_day date := (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date + 30;
  last_day date := first_day + 1;
  save_fn regprocedure := to_regprocedure('public.save_admin_package_with_departures(uuid,uuid,text,text,text,text,text,numeric,text,integer,integer,text[],text[],text,boolean,text,text[],text[],text,jsonb,timestamptz,text,jsonb)');
  enquiry_fn regprocedure := to_regprocedure('public.insert_customer_enquiry_with_departure(jsonb,text,uuid,date,date,numeric,text,text)');
BEGIN
  IF save_fn IS NULL OR enquiry_fn IS NULL THEN
    RAISE EXCEPTION 'Missing fixed-departure functions. Check the migration order.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.customer_enquiries)
    OR EXISTS (SELECT 1 FROM public.packages)
    OR EXISTS (SELECT 1 FROM public.destinations)
    OR EXISTS (SELECT 1 FROM customer_enquiry_private.zoho_crm_auto_sync_control
               WHERE enabled OR activated_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Stop. This test requires an empty disposable database with automatic CRM sync never activated.';
  END IF;
  IF has_function_privilege('anon',save_fn,'EXECUTE')
    OR has_function_privilege('anon',enquiry_fn,'EXECUTE')
    OR has_function_privilege('authenticated',enquiry_fn,'EXECUTE')
    OR NOT has_function_privilege('authenticated',save_fn,'EXECUTE')
    OR NOT has_function_privilege('service_role',enquiry_fn,'EXECUTE') THEN
    RAISE EXCEPTION 'Unexpected function permissions.';
  END IF;
  IF (SELECT relrowsecurity FROM pg_class WHERE oid='public.package_batches'::regclass) IS DISTINCT FROM true
    OR NOT has_table_privilege('anon','public.package_batches','SELECT')
    OR has_table_privilege('anon','public.package_batches','INSERT,UPDATE,DELETE')
    OR has_table_privilege('authenticated','public.package_batches','INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'Unexpected batch table permissions or RLS disabled.';
  END IF;

  INSERT INTO public.admin_users(user_id) VALUES (admin_id);
  PERFORM set_config('request.jwt.claim.sub',admin_id::text,true);
  INSERT INTO public.destinations(name,slug,is_published)
    VALUES ('Synthetic departure destination','synthetic-departure-destination',true)
    RETURNING id INTO dest_id;

  saved := public.save_admin_package_with_departures(
    p_package_id => NULL, p_destination_id => dest_id,
    p_name => 'Synthetic fixed journey', p_slug => 'synthetic-fixed-journey',
    p_description => NULL, p_short_description => NULL, p_category => NULL,
    p_price => 25000, p_price_basis => 'Per person',
    p_duration_days => 2, p_duration_nights => 1,
    p_inclusions => ARRAY[]::text[], p_exclusions => ARRAY[]::text[],
    p_status => 'published', p_is_featured => false,
    p_cover_image_url => NULL, p_gallery_image_urls => ARRAY[]::text[],
    p_notes => ARRAY[]::text[], p_pricing_terms => NULL,
    p_itinerary => '[]'::jsonb, p_expected_updated_at => NULL,
    p_departure_type => 'fixed',
    p_batches => jsonb_build_array(jsonb_build_object(
      'departure_date',first_day,'return_date',last_day,'price_override',24999))
  );
  pkg := (saved #>> '{package,id}')::uuid;
  batch_id_test := (saved #>> '{batches,0,id}')::uuid;
  IF pkg IS NULL OR batch_id_test IS NULL THEN
    RAISE EXCEPTION 'The admin save did not return package and batch IDs.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.package_departures WHERE package_id=pkg) THEN
    RAISE EXCEPTION 'The fixed-batch save unexpectedly created legacy departure rows.';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
      AND table_name='package_batches' AND column_name IN
      ('availability_status','capacity','remaining_seats','seat_count','status')) THEN
    RAISE EXCEPTION 'Unexpected availability or capacity column on package_batches.';
  END IF;

  -- Exercise the actual anonymous read policy, including parent-table permissions.
  INSERT INTO public.package_batches(package_id,departure_date,return_date)
    VALUES (pkg,first_day-35,first_day-34);
  PERFORM set_config('request.jwt.claim.sub','',true);
  SET LOCAL ROLE anon;
  IF NOT EXISTS (SELECT 1 FROM public.package_batches WHERE id=batch_id_test)
    OR EXISTS (SELECT 1 FROM public.package_batches WHERE package_id=pkg AND departure_date<first_day) THEN
    RAISE EXCEPTION 'Public access must show the upcoming batch and hide the expired batch.';
  END IF;
  RESET ROLE;
  UPDATE public.destinations SET is_published=false WHERE id=dest_id;
  SET LOCAL ROLE anon;
  IF EXISTS (SELECT 1 FROM public.package_batches WHERE id=batch_id_test) THEN
    RAISE EXCEPTION 'A hidden destination exposed its batches.';
  END IF;
  RESET ROLE;
  UPDATE public.destinations SET is_published=true WHERE id=dest_id;

  -- A legacy status must have no effect on a fixed batch for the same date.
  INSERT INTO public.package_departures(package_id,departure_date,status)
    VALUES (pkg,first_day,'fully_booked');
  -- SHA-256 produces the 64 lowercase hex characters required by customer_enquiries.
  payload := jsonb_build_object(
    'full_name','Synthetic Traveller','mobile_number','+919876543210',
    'package_id',pkg,'expected_travel_date',first_day,'number_of_travellers',250,
    'message','Synthetic SQL integration test','enquiry_source','contact_page',
    'source_page','/contact',
    'idempotency_key_hash',encode(sha256(uuid_send(gen_random_uuid())),'hex'),
    'request_fingerprint',encode(sha256(uuid_send(gen_random_uuid())),'hex')
  );
  result_json := public.insert_customer_enquiry_with_departure(
    payload,'synthetic-fixed-journey',batch_id_test,first_day,last_day,
    24999,'Per person','Synthetic fixed journey');
  enquiry := (result_json ->> 'id')::uuid;
  IF result_json ->> 'state' IS DISTINCT FROM 'stored' OR enquiry IS NULL THEN
    RAISE EXCEPTION 'Enquiry storage failed: %',result_json;
  END IF;
  payload := payload || jsonb_build_object(
    'idempotency_key_hash',encode(sha256(uuid_send(gen_random_uuid())),'hex'),
    'request_fingerprint',encode(sha256(uuid_send(gen_random_uuid())),'hex')
  );
  UPDATE public.package_batches SET price_override=25999 WHERE id=batch_id_test;
  result_json := public.insert_customer_enquiry_with_departure(
    payload,'synthetic-fixed-journey',batch_id_test,first_day,last_day,
    24999,'Per person','Synthetic fixed journey');
  IF result_json ->> 'state' IS DISTINCT FROM 'batch_changed'
    OR (result_json #>> '{batch,effectivePrice}')::numeric IS DISTINCT FROM 25999
    OR EXISTS (SELECT 1 FROM public.customer_enquiries WHERE package_id=pkg AND id<>enquiry) THEN
    RAISE EXCEPTION 'A changed price must require reconfirmation without a new row: %',result_json;
  END IF;
  UPDATE public.package_batches SET price_override=NULL WHERE id=batch_id_test;
  result_json := public.insert_customer_enquiry_with_departure(
    payload,'synthetic-fixed-journey',batch_id_test,first_day,last_day,
    25000,'Per person','Synthetic fixed journey');
  IF result_json ->> 'state' IS DISTINCT FROM 'stored' OR NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries WHERE id=(result_json ->> 'id')::uuid
    AND effective_price_snapshot=25000 AND selected_batch_id=batch_id_test
  ) THEN
    RAISE EXCEPTION 'Missing override must use the package price: %',result_json;
  END IF;

  DELETE FROM public.package_batches WHERE id=batch_id_test;
  IF NOT EXISTS (
    SELECT 1 FROM public.customer_enquiries
    WHERE id=enquiry AND selected_batch_id=batch_id_test
      AND departure_date_snapshot=first_day AND return_date_snapshot=last_day
      AND number_of_travellers=250 AND expected_travel_date=first_day AND effective_price_snapshot=24999
      AND departure_type_snapshot='fixed' AND price_basis_snapshot='Per person'
      AND package_name_snapshot='Synthetic fixed journey'
  ) THEN
    RAISE EXCEPTION 'Editing or deleting the batch damaged the original enquiry snapshot.';
  END IF;

  PERFORM set_config('request.jwt.claim.sub',admin_id::text,true);
  SELECT updated_at INTO package_updated_at FROM public.packages WHERE id=pkg;
  BEGIN
    PERFORM public.set_admin_package_status(pkg,'published',package_updated_at);
    RAISE EXCEPTION 'A fixed package without an upcoming priced batch was published.';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;
END
$test$;
ROLLBACK;
SELECT 'PASS: legacy isolation, grants, public visibility, price override and fallback, stale-price reconfirmation, snapshot retention and status-publish guard' AS result;
