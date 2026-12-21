BEGIN;

DO $preflight$
BEGIN
  IF to_regclass('public.packages') IS NULL
    OR to_regclass('public.destinations') IS NULL
    OR to_regclass('public.admin_users') IS NULL
    OR to_regclass('public.customer_enquiries') IS NULL
    OR to_regclass('public.itinerary_days') IS NULL
    OR to_regprocedure(
      'public.save_admin_package_with_itinerary_unchecked(uuid,uuid,text,text,text,text,text,numeric,text,integer,integer,text[],text[],text,boolean,text,text[],text[],text,jsonb)'
    ) IS NULL THEN
    RAISE EXCEPTION 'Apply the package-management and customer-enquiry migrations before fixed departures.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'packages'
      AND column_name = 'departure_type'
  ) OR to_regclass('public.package_batches') IS NOT NULL THEN
    RAISE EXCEPTION 'Fixed-departure objects already exist. Inspect the database before applying this migration again.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'customer_enquiries'
      AND column_name IN (
        'selected_batch_id',
        'departure_type_snapshot',
        'departure_date_snapshot',
        'return_date_snapshot',
        'effective_price_snapshot',
        'price_basis_snapshot',
        'package_name_snapshot'
      )
  ) THEN
    RAISE EXCEPTION 'Fixed-departure enquiry snapshot columns already exist. Inspect the database before applying this migration again.';
  END IF;
END
$preflight$;

ALTER TABLE public.packages
  ADD COLUMN departure_type text NOT NULL DEFAULT 'flexible'
    CHECK (departure_type IN ('flexible', 'fixed'));

CREATE TABLE public.package_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id uuid NOT NULL REFERENCES public.packages(id) ON DELETE CASCADE,
  departure_date date NOT NULL,
  return_date date NOT NULL,
  price_override numeric,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT package_batches_date_range_check CHECK (return_date >= departure_date),
  CONSTRAINT package_batches_price_check CHECK (price_override IS NULL OR (price_override >= 0 AND price_override < 'Infinity'::numeric)),
  CONSTRAINT package_batches_package_departure_uidx UNIQUE (package_id, departure_date) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE INDEX package_batches_upcoming_idx
  ON public.package_batches (departure_date, package_id);

CREATE OR REPLACE FUNCTION public.set_admin_package_status(
  p_package_id uuid,
  p_status text,
  p_expected_updated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_package public.packages%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can update package status.';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('draft', 'published', 'archived') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package status must be draft, published or archived.';
  END IF;

  SELECT package.* INTO v_package
  FROM public.packages AS package
  WHERE package.id = p_package_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The package to update was not found.';
  END IF;
  IF p_expected_updated_at IS NULL
    OR v_package.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'This package changed after you opened the editor. Reload the latest package before saving again.';
  END IF;
  IF p_status = 'published'
    AND v_package.departure_type = 'fixed'
    AND NOT EXISTS (
      SELECT 1
      FROM public.package_batches AS batch
      WHERE batch.package_id = v_package.id
        AND batch.departure_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
        AND batch.return_date >= batch.departure_date
        AND coalesce(batch.price_override, v_package.price) >= 0
        AND coalesce(batch.price_override, v_package.price) < 'Infinity'::numeric
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A fixed-departure package requires an upcoming priced batch before it can be published.';
  END IF;

  UPDATE public.packages
  SET status = p_status,
      updated_at = greatest(clock_timestamp(), v_package.updated_at + interval '1 microsecond')
  WHERE id = v_package.id
  RETURNING * INTO v_package;
  RETURN jsonb_build_object('package', to_jsonb(v_package));
END;
$function$;

REVOKE ALL ON FUNCTION public.set_admin_package_status(uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_admin_package_status(uuid, text, timestamptz)
  TO authenticated;

create or replace function public.save_admin_package_with_itinerary_v2(
  p_package_id uuid,
  p_destination_id uuid,
  p_name text,
  p_slug text,
  p_description text,
  p_short_description text,
  p_category text,
  p_price numeric,
  p_price_basis text,
  p_duration_days integer,
  p_duration_nights integer,
  p_inclusions text[],
  p_exclusions text[],
  p_status text,
  p_is_featured boolean,
  p_cover_image_url text,
  p_gallery_image_urls text[],
  p_notes text[],
  p_pricing_terms text,
  p_itinerary jsonb,
  p_expected_updated_at timestamptz,
  p_departures jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_current_updated_at timestamptz;
  v_package public.packages%rowtype;
  v_saved_package jsonb;
  v_itinerary jsonb;
  v_departures jsonb;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save packages.';
  end if;

  if p_departures is null or jsonb_typeof(p_departures) <> 'array' then
    raise exception using errcode = '22023', message = 'Package departures must be a JSON array.';
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(p_departures) as departure(departure_date date, status text)
    where departure.departure_date is null
      or (
        departure.status is not null
        and departure.status not in ('available', 'limited_seats', 'fully_booked')
      )
  ) then
    raise exception using errcode = '22023', message = 'Package departures contain an invalid date or status.';
  end if;

  if exists (
    select departure.departure_date
    from jsonb_to_recordset(p_departures) as departure(departure_date date)
    group by departure.departure_date
    having count(*) > 1
  ) then
    raise exception using errcode = '23505', message = 'Departure dates must be unique within a package.';
  end if;

  if p_package_id is null then
    if p_expected_updated_at is not null then
      raise exception using errcode = '22023', message = 'New packages cannot have an expected update timestamp.';
    end if;
  else
    select package.updated_at
    into v_current_updated_at
    from public.packages as package
    where package.id = p_package_id
    for update;

    if not found then
      raise exception using errcode = 'P0002', message = 'The package to update was not found.';
    end if;

    if p_expected_updated_at is null
      or v_current_updated_at is distinct from p_expected_updated_at then
      raise exception using errcode = '40001', message = 'This package changed after you opened the editor. Reload the latest package before saving again.';
    end if;
  end if;

  -- This older API cannot validate or save fixed batches. The row lock above
  -- ensures the package type cannot change between this check and the save.
  if p_package_id is not null and exists (
    select 1 from public.packages where id=p_package_id and departure_type='fixed'
  ) then
    raise exception using errcode='55000', message='Use the batch-aware editor for a fixed-departure package.';
  end if;

  v_saved_package := public.save_admin_package_with_itinerary_unchecked(
    p_package_id,
    p_destination_id,
    p_name,
    p_slug,
    p_description,
    p_short_description,
    p_category,
    p_price,
    p_price_basis,
    p_duration_days,
    p_duration_nights,
    p_inclusions,
    p_exclusions,
    p_status,
    p_is_featured,
    p_cover_image_url,
    p_gallery_image_urls,
    p_notes,
    p_pricing_terms,
    p_itinerary
  );
  v_package := jsonb_populate_record(null::public.packages, v_saved_package -> 'package');

  delete from public.package_departures
  where package_id = v_package.id;

  insert into public.package_departures (package_id, departure_date, status)
  select v_package.id, departure.departure_date, departure.status
  from jsonb_to_recordset(p_departures) as departure(departure_date date, status text)
  order by departure.departure_date;

  update public.packages
  set updated_at = greatest(clock_timestamp(), v_package.updated_at + interval '1 microsecond')
  where id = v_package.id
  returning * into v_package;

  select coalesce(jsonb_agg(to_jsonb(day) order by day.day_number), '[]'::jsonb)
  into v_itinerary
  from public.itinerary_days as day
  where day.package_id = v_package.id;

  select coalesce(jsonb_agg(to_jsonb(departure) order by departure.departure_date), '[]'::jsonb)
  into v_departures
  from public.package_departures as departure
  where departure.package_id = v_package.id;

  return jsonb_build_object(
    'package', to_jsonb(v_package),
    'itinerary', v_itinerary,
    'departures', v_departures
  );
end;
$function$;

revoke all on function public.save_admin_package_with_itinerary_v2(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb, timestamptz, jsonb
) from public, anon, authenticated, service_role;

grant execute on function public.save_admin_package_with_itinerary_v2(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb, timestamptz, jsonb
) to authenticated;

ALTER TABLE public.package_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.package_batches FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.package_batches TO anon, authenticated;

CREATE POLICY package_batches_public_read
  ON public.package_batches
  FOR SELECT
  TO anon, authenticated
  USING (
    departure_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date
    AND EXISTS (
      SELECT 1
      FROM public.packages AS package
      JOIN public.destinations AS destination ON destination.id = package.destination_id
      WHERE package.id = package_batches.package_id
        AND package.departure_type = 'fixed'
        AND package.status = 'published'
        AND destination.is_published = true
    )
  );

CREATE POLICY package_batches_admin_read
  ON public.package_batches
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.admin_users AS administrator
      WHERE administrator.user_id = auth.uid()
    )
  );

ALTER TABLE public.customer_enquiries
  ADD COLUMN selected_batch_id uuid,
  ADD COLUMN departure_type_snapshot text
    CHECK (departure_type_snapshot IS NULL OR departure_type_snapshot IN ('flexible', 'fixed')),
  ADD COLUMN departure_date_snapshot date,
  ADD COLUMN return_date_snapshot date,
  ADD COLUMN effective_price_snapshot numeric
    CHECK (effective_price_snapshot IS NULL OR effective_price_snapshot >= 0),
  ADD COLUMN price_basis_snapshot text,
  ADD COLUMN package_name_snapshot text;

COMMENT ON COLUMN public.customer_enquiries.selected_batch_id IS
  'Immutable batch UUID snapshot; intentionally has no foreign key so batch removal cannot alter enquiry history.';
COMMENT ON COLUMN public.customer_enquiries.departure_date_snapshot IS
  'Departure date copied from the verified batch at enquiry creation; immutable historical snapshot.';

CREATE FUNCTION public.set_package_batch_updated_at()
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

REVOKE ALL ON FUNCTION public.set_package_batch_updated_at()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER package_batches_updated_at
BEFORE UPDATE ON public.package_batches
FOR EACH ROW EXECUTE FUNCTION public.set_package_batch_updated_at();

CREATE FUNCTION public.save_admin_package_with_departures(
  p_package_id uuid,
  p_destination_id uuid,
  p_name text,
  p_slug text,
  p_description text,
  p_short_description text,
  p_category text,
  p_price numeric,
  p_price_basis text,
  p_duration_days integer,
  p_duration_nights integer,
  p_inclusions text[],
  p_exclusions text[],
  p_status text,
  p_is_featured boolean,
  p_cover_image_url text,
  p_gallery_image_urls text[],
  p_notes text[],
  p_pricing_terms text,
  p_itinerary jsonb,
  p_expected_updated_at timestamptz,
  p_departure_type text,
  p_batches jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_current_updated_at timestamptz;
  v_package public.packages%ROWTYPE;
  v_saved jsonb;
  v_itinerary jsonb;
  v_batches jsonb;
  v_today date := (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date;
  v_batch jsonb;
  v_batch_id uuid;
  v_departure_date date;
  v_return_date date;
  v_price numeric;
  v_keep_ids uuid[] := '{}';
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save packages.';
  END IF;
  IF p_departure_type NOT IN ('flexible', 'fixed') OR p_departure_type IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Select a valid departure type.';
  END IF;
  IF p_batches IS NULL OR jsonb_typeof(p_batches) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package batches must be a JSON array.';
  END IF;
  IF p_package_id IS NULL THEN
    IF p_expected_updated_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'New packages cannot have an expected update timestamp.';
    END IF;
  ELSE
    SELECT package.updated_at INTO v_current_updated_at
    FROM public.packages AS package
    WHERE package.id = p_package_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The package to update was not found.';
    END IF;
    IF p_expected_updated_at IS NULL OR v_current_updated_at IS DISTINCT FROM p_expected_updated_at THEN
      RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'This package changed after you opened the editor. Reload the latest package before saving again.';
    END IF;
  END IF;

  FOR v_batch IN SELECT value FROM jsonb_array_elements(p_batches)
  LOOP
    IF jsonb_typeof(v_batch) <> 'object'
      OR NOT (v_batch ? 'departure_date')
      OR NOT (v_batch ? 'return_date') THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Each batch requires departure and return dates.';
    END IF;
    v_departure_date := (v_batch ->> 'departure_date')::date;
    v_return_date := (v_batch ->> 'return_date')::date;
    v_price := NULLIF(v_batch ->> 'price_override', '')::numeric;
    IF v_departure_date IS NULL OR v_return_date IS NULL
      OR NOT isfinite(v_departure_date) OR NOT isfinite(v_return_date)
      OR v_return_date < v_departure_date
      OR (v_price IS NOT NULL AND (v_price < 0 OR v_price >= 'Infinity'::numeric)) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Batch dates or price are invalid.';
    END IF;
    IF v_batch ? 'id' AND NULLIF(v_batch ->> 'id', '') IS NOT NULL THEN
      v_batch_id := (v_batch ->> 'id')::uuid;
      IF p_package_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.package_batches
        WHERE id = v_batch_id AND package_id = p_package_id
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A batch does not belong to this package.';
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_batches) AS incoming(item)
    WHERE NULLIF(item ->> 'id', '') IS NOT NULL
    GROUP BY (item ->> 'id')::uuid
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Each batch ID may appear only once per save.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_batches)
      AS batch(departure_date date)
    GROUP BY departure_date
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Departure dates must be unique within a package.';
  END IF;

  IF p_departure_type = 'fixed' AND p_status = 'published' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(p_batches)
        AS batch(departure_date date, return_date date, price_override text)
      WHERE departure_date >= v_today
        AND return_date >= departure_date
        AND coalesce(NULLIF(price_override, '')::numeric, p_price) IS NOT NULL
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A published fixed-departure package requires at least one upcoming priced batch.';
    END IF;
  END IF;

  v_saved := public.save_admin_package_with_itinerary_unchecked(
    p_package_id, p_destination_id, p_name, p_slug, p_description,
    p_short_description, p_category, p_price, p_price_basis,
    p_duration_days, p_duration_nights, p_inclusions, p_exclusions,
    p_status, p_is_featured, p_cover_image_url, p_gallery_image_urls,
    p_notes, p_pricing_terms, p_itinerary
  );
  v_package := jsonb_populate_record(NULL::public.packages, v_saved -> 'package');

  UPDATE public.packages
  SET departure_type = p_departure_type,
      updated_at = greatest(clock_timestamp(), v_package.updated_at + interval '1 microsecond')
  WHERE id = v_package.id
  RETURNING * INTO v_package;

  IF p_departure_type = 'fixed' THEN
    -- Permit swapping dates or replacing a removed batch on the same date.
    SET CONSTRAINTS public.package_batches_package_departure_uidx DEFERRED;
    FOR v_batch IN SELECT value FROM jsonb_array_elements(p_batches)
    LOOP
      v_batch_id := NULLIF(v_batch ->> 'id', '')::uuid;
      v_departure_date := (v_batch ->> 'departure_date')::date;
      v_return_date := (v_batch ->> 'return_date')::date;
      v_price := NULLIF(v_batch ->> 'price_override', '')::numeric;
      IF v_batch_id IS NULL THEN
        INSERT INTO public.package_batches (package_id, departure_date, return_date, price_override)
        VALUES (v_package.id, v_departure_date, v_return_date, v_price)
        RETURNING id INTO v_batch_id;
      ELSE
        UPDATE public.package_batches
        SET departure_date = v_departure_date,
            return_date = v_return_date,
            price_override = v_price
        WHERE id = v_batch_id AND package_id = v_package.id;
      END IF;
      v_keep_ids := array_append(v_keep_ids, v_batch_id);
    END LOOP;
    DELETE FROM public.package_batches
    WHERE package_id = v_package.id
      AND NOT (id = ANY(v_keep_ids));
    SET CONSTRAINTS public.package_batches_package_departure_uidx IMMEDIATE;
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(day) ORDER BY day.day_number), '[]'::jsonb)
  INTO v_itinerary
  FROM public.itinerary_days AS day
  WHERE day.package_id = v_package.id;
  SELECT coalesce(jsonb_agg(to_jsonb(batch) ORDER BY batch.departure_date), '[]'::jsonb)
  INTO v_batches
  FROM public.package_batches AS batch
  WHERE batch.package_id = v_package.id;

  RETURN jsonb_build_object(
    'package', to_jsonb(v_package),
    'itinerary', v_itinerary,
    'batches', v_batches
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_with_departures(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb,
  timestamptz, text, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_with_departures(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb,
  timestamptz, text, jsonb
) TO authenticated;

CREATE FUNCTION public.insert_customer_enquiry_with_departure(
  p_record jsonb,
  p_package_slug text,
  p_batch_id uuid,
  p_expected_departure_date date,
  p_expected_return_date date,
  p_expected_effective_price numeric,
  p_expected_price_basis text,
  p_expected_package_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_record public.customer_enquiries%ROWTYPE;
  v_package public.packages%ROWTYPE;
  v_batch public.package_batches%ROWTYPE;
  v_effective_price numeric;
  v_today date := (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date;
  v_enquiry_id uuid;
BEGIN
  IF p_record IS NULL OR jsonb_typeof(p_record) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Enquiry record is invalid.';
  END IF;
  v_record := jsonb_populate_record(NULL::public.customer_enquiries, p_record);
  IF v_record.package_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A verified package is required for this operation.';
  END IF;

  SELECT package.* INTO v_package
  FROM public.packages AS package
  JOIN public.destinations AS destination ON destination.id = package.destination_id
  WHERE package.id = v_record.package_id
    AND package.slug = p_package_slug
    AND package.status = 'published'
    AND destination.is_published IS TRUE
  FOR SHARE OF package, destination;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('state', 'batch_unavailable');
  END IF;

  IF p_batch_id IS NOT NULL THEN
    IF v_package.departure_type <> 'fixed' THEN
      RETURN jsonb_build_object('state', 'batch_unavailable');
    END IF;
    SELECT batch.* INTO v_batch
    FROM public.package_batches AS batch
    WHERE batch.id = p_batch_id
      AND batch.package_id = v_package.id
    FOR UPDATE;
    IF NOT FOUND OR v_batch.departure_date < v_today THEN
      RETURN jsonb_build_object('state', 'batch_unavailable');
    END IF;
    v_effective_price := coalesce(v_batch.price_override, v_package.price);
    IF v_batch.departure_date IS DISTINCT FROM p_expected_departure_date
      OR v_batch.return_date IS DISTINCT FROM p_expected_return_date
      OR v_effective_price IS DISTINCT FROM p_expected_effective_price
      OR v_package.price_basis IS DISTINCT FROM p_expected_price_basis
      OR v_package.name IS DISTINCT FROM p_expected_package_name THEN
      RETURN jsonb_build_object(
        'state', 'batch_changed',
        'batch', jsonb_build_object(
          'id', v_batch.id,
          'departureDate', v_batch.departure_date,
          'returnDate', v_batch.return_date,
          'effectivePrice', v_effective_price,
          'priceBasis', v_package.price_basis,
          'packageName', v_package.name
        )
      );
    END IF;
    v_record.selected_batch_id := v_batch.id;
    v_record.departure_date_snapshot := v_batch.departure_date;
    v_record.return_date_snapshot := v_batch.return_date;
    v_record.effective_price_snapshot := v_effective_price;
    v_record.expected_travel_date := v_batch.departure_date;
  ELSE
    IF v_package.departure_type = 'fixed' THEN
      v_record.expected_travel_date := NULL;
    END IF;
    v_record.selected_batch_id := NULL;
    v_record.departure_date_snapshot := NULL;
    v_record.return_date_snapshot := NULL;
    v_record.effective_price_snapshot := v_package.price;
  END IF;

  v_record.departure_type_snapshot := v_package.departure_type;
  v_record.price_basis_snapshot := v_package.price_basis;
  v_record.package_name_snapshot := v_package.name;
  v_record.interested_package := v_package.name;
  v_record.crm_status := 'pending';
  v_record.crm_attempt_count := 0;

  INSERT INTO public.customer_enquiries (
    full_name, mobile_number, email, interested_package, package_id,
    expected_travel_date, number_of_travellers, message, enquiry_source,
    source_page, crm_status, crm_attempt_count, idempotency_key_hash,
    request_fingerprint, selected_batch_id, departure_type_snapshot,
    departure_date_snapshot, return_date_snapshot, effective_price_snapshot,
    price_basis_snapshot, package_name_snapshot
  )
  VALUES (
    v_record.full_name, v_record.mobile_number, v_record.email, v_record.interested_package,
    v_record.package_id, v_record.expected_travel_date, v_record.number_of_travellers,
    v_record.message, v_record.enquiry_source, v_record.source_page,
    v_record.crm_status, v_record.crm_attempt_count, v_record.idempotency_key_hash,
    v_record.request_fingerprint, v_record.selected_batch_id, v_record.departure_type_snapshot,
    v_record.departure_date_snapshot, v_record.return_date_snapshot,
    v_record.effective_price_snapshot, v_record.price_basis_snapshot, v_record.package_name_snapshot
  )
  RETURNING id INTO v_enquiry_id;

  RETURN jsonb_build_object('state', 'stored', 'id', v_enquiry_id);
END;
$function$;

ALTER FUNCTION public.insert_customer_enquiry_with_departure(
  jsonb, text, uuid, date, date, numeric, text, text
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.insert_customer_enquiry_with_departure(
  jsonb, text, uuid, date, date, numeric, text, text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.insert_customer_enquiry_with_departure(
  jsonb, text, uuid, date, date, numeric, text, text
) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
