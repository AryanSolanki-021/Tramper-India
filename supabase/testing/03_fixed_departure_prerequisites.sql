-- TRAMPER India | 03 | TEST ONLY
-- Run the entire script once, as postgres, on tramper-india-testing after 01_setup.sql.
-- Requires the original empty test tables and untouched CRM activation switch.
-- All setup runs in one transaction. No production data, credentials or external calls.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $guard$
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL OR to_regclass('public.customer_enquiries') IS NULL
    OR to_regclass('public.packages') IS NULL OR to_regclass('public.destinations') IS NULL
    OR to_regclass('public.admin_users') IS NULL
    OR to_regclass('customer_enquiry_private.zoho_crm_auto_sync_control') IS NULL THEN
    RAISE EXCEPTION 'Missing 01_setup.sql prerequisites. Check the testing project.';
  END IF;
  IF to_regclass('public.itinerary_days') IS NOT NULL OR to_regclass('public.package_images') IS NOT NULL
    OR to_regclass('public.package_departures') IS NOT NULL OR to_regclass('public.package_batches') IS NOT NULL
    OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
        AND table_name='packages' AND column_name IN ('departure_type','price','name','updated_at'))
    OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace
        AND proname IN ('save_admin_package_with_itinerary','save_admin_package_images','save_admin_package_with_itinerary_unchecked')) THEN
    RAISE EXCEPTION 'Existing package setup detected. Stop and check the project. Do not rerun on production.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.packages) OR EXISTS (SELECT 1 FROM public.destinations)
    OR EXISTS (SELECT 1 FROM public.customer_enquiries) OR EXISTS (SELECT 1 FROM public.admin_users)
    OR NOT EXISTS (SELECT 1 FROM customer_enquiry_private.zoho_crm_auto_sync_control
                   WHERE singleton AND NOT enabled AND activated_at IS NULL) THEN
    RAISE EXCEPTION 'Requires empty test tables and automatic CRM sync never activated.';
  END IF;
END
$guard$;

-- Extend the minimal tables from the disposable CRM setup.
ALTER TABLE public.destinations
  ADD COLUMN name text, ADD COLUMN slug text, ADD COLUMN description text,
  ADD COLUMN cover_image_url text, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.packages
  ADD COLUMN name text, ADD COLUMN description text, ADD COLUMN price numeric,
  ADD COLUMN duration_days integer, ADD COLUMN duration_nights integer,
  ADD COLUMN inclusions text[] NOT NULL DEFAULT '{}', ADD COLUMN exclusions text[] NOT NULL DEFAULT '{}',
  ADD COLUMN is_featured boolean NOT NULL DEFAULT false,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TABLE public.itinerary_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id uuid NOT NULL REFERENCES public.packages(id) ON DELETE CASCADE,
  day_number integer NOT NULL, title text NOT NULL, description text NOT NULL, overnight_location text
);
CREATE TABLE public.package_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id uuid NOT NULL REFERENCES public.packages(id) ON DELETE CASCADE,
  cloudinary_public_id text NOT NULL, secure_url text NOT NULL,
  alt_text text NOT NULL DEFAULT 'Package image',
  image_type text NOT NULL CHECK (image_type IN ('cover','gallery')),
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (package_id,cloudinary_public_id), UNIQUE (package_id,image_type,sort_order)
);
ALTER TABLE public.itinerary_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.package_images ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.itinerary_days, public.package_images FROM PUBLIC, anon, authenticated;
-- Test-only read policies for the nested package and destination checks in batch RLS.
ALTER TABLE public.destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.packages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.packages, public.destinations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.packages, public.destinations TO anon, authenticated;
CREATE POLICY test_published_destinations ON public.destinations FOR SELECT
  TO anon, authenticated USING (is_published IS TRUE);
CREATE POLICY test_published_packages ON public.packages FOR SELECT
  TO anon, authenticated USING (status='published' AND EXISTS (
    SELECT 1 FROM public.destinations d WHERE d.id=packages.destination_id AND d.is_published IS TRUE
  ));

-- 20261208235726_package_management.sql | initial package and itinerary save
ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS category text, ADD COLUMN IF NOT EXISTS short_description text,
  ADD COLUMN IF NOT EXISTS price_basis text, ADD COLUMN IF NOT EXISTS notes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS pricing_terms text, ADD COLUMN IF NOT EXISTS cover_image_url text,
  ADD COLUMN IF NOT EXISTS gallery_image_urls text[] NOT NULL DEFAULT '{}';
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM public.itinerary_days GROUP BY package_id,day_number HAVING count(*)>1) THEN
    RAISE EXCEPTION 'Cannot add itinerary day uniqueness: duplicate package_id/day_number rows already exist.';
  END IF;
END
$migration$;
CREATE UNIQUE INDEX IF NOT EXISTS itinerary_days_package_day_number_uidx
  ON public.itinerary_days(package_id,day_number);
ALTER TABLE public.itinerary_days ALTER COLUMN id SET DEFAULT gen_random_uuid();

CREATE OR REPLACE FUNCTION public.save_admin_package_with_itinerary(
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
  p_itinerary jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_package public.packages%ROWTYPE;
  v_status public.packages.status%TYPE;
  v_itinerary jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id=auth.uid()) THEN
    RAISE EXCEPTION USING errcode='42501', message='Only authorized administrators can save packages.';
  END IF;
  IF nullif(btrim(p_name),'') IS NULL THEN
    RAISE EXCEPTION USING errcode='22023', message='Package name is required.';
  END IF;
  IF p_destination_id IS NULL THEN
    RAISE EXCEPTION USING errcode='22023', message='A destination is required.';
  END IF;
  IF nullif(btrim(p_slug),'') IS NULL THEN
    RAISE EXCEPTION USING errcode='22023', message='Package slug is required.';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('draft','published','archived') THEN
    RAISE EXCEPTION USING errcode='22023', message='Package status must be draft, published or archived.';
  END IF;
  SELECT package_record.status INTO v_status
  FROM jsonb_populate_record(NULL::public.packages,jsonb_build_object('status',p_status)) AS package_record;
  IF p_itinerary IS NULL OR jsonb_typeof(p_itinerary)<>'array' THEN
    RAISE EXCEPTION USING errcode='22023', message='Itinerary must be a JSON array.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_itinerary) AS day(day_number integer,title text,description text,overnight_location text)
    WHERE day.day_number IS NULL OR day.day_number<1 OR nullif(btrim(day.title),'') IS NULL OR nullif(btrim(day.description),'') IS NULL) THEN
    RAISE EXCEPTION USING errcode='22023', message='Every itinerary day requires a positive day number, title and description.';
  END IF;
  IF EXISTS (SELECT day.day_number FROM jsonb_to_recordset(p_itinerary) AS day(day_number integer,title text,description text,overnight_location text)
    GROUP BY day.day_number HAVING count(*)>1) THEN
    RAISE EXCEPTION USING errcode='23505', message='Itinerary day numbers must be unique within a package.';
  END IF;
  IF p_package_id IS NULL THEN
    INSERT INTO public.packages (
      destination_id,name,slug,description,short_description,category,price,price_basis,duration_days,
      duration_nights,inclusions,exclusions,status,is_featured,notes,pricing_terms,cover_image_url,gallery_image_urls,updated_at
    ) VALUES (
      p_destination_id,btrim(p_name),btrim(p_slug),p_description,p_short_description,p_category,p_price,p_price_basis,
      p_duration_days,p_duration_nights,coalesce(p_inclusions,'{}'::text[]),coalesce(p_exclusions,'{}'::text[]),
      v_status,coalesce(p_is_featured,false),coalesce(p_notes,'{}'::text[]),p_pricing_terms,p_cover_image_url,
      coalesce(p_gallery_image_urls,'{}'::text[]),now()
    ) RETURNING * INTO v_package;
  ELSE
    UPDATE public.packages SET destination_id=p_destination_id,name=btrim(p_name),slug=btrim(p_slug),
      description=p_description,short_description=p_short_description,category=p_category,price=p_price,
      price_basis=p_price_basis,duration_days=p_duration_days,duration_nights=p_duration_nights,
      inclusions=coalesce(p_inclusions,'{}'::text[]),exclusions=coalesce(p_exclusions,'{}'::text[]),
      status=v_status,is_featured=coalesce(p_is_featured,false),notes=coalesce(p_notes,'{}'::text[]),
      pricing_terms=p_pricing_terms,cover_image_url=p_cover_image_url,
      gallery_image_urls=coalesce(p_gallery_image_urls,'{}'::text[]),updated_at=now()
    WHERE id=p_package_id RETURNING * INTO v_package;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING errcode='P0002', message='The package to update was not found.';
    END IF;
  END IF;
  DELETE FROM public.itinerary_days WHERE package_id=v_package.id;
  INSERT INTO public.itinerary_days(package_id,day_number,title,description,overnight_location)
  SELECT v_package.id,day.day_number,btrim(day.title),btrim(day.description),nullif(btrim(day.overnight_location),'')
  FROM jsonb_to_recordset(p_itinerary) AS day(day_number integer,title text,description text,overnight_location text);
  SELECT coalesce(jsonb_agg(to_jsonb(day) ORDER BY day.day_number),'[]'::jsonb) INTO v_itinerary
  FROM public.itinerary_days AS day WHERE day.package_id=v_package.id;
  RETURN jsonb_build_object('package',to_jsonb(v_package),'itinerary',v_itinerary);
END;
$function$;
REVOKE ALL ON FUNCTION public.save_admin_package_with_itinerary(uuid,uuid,text,text,text,text,text,numeric,text,integer,integer,text[],text[],text,boolean,text,text[],text[],text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_admin_package_with_itinerary(uuid,uuid,text,text,text,text,text,numeric,text,integer,integer,text[],text[],text,boolean,text,text[],text[],text,jsonb) TO authenticated;

-- 20261209005820_package_images.sql | initial image save
DO $verify_schema$
DECLARE v_missing_columns text;
BEGIN
  IF to_regclass('public.package_images') IS NULL THEN
    RAISE EXCEPTION 'Required table public.package_images does not exist.';
  END IF;
  SELECT string_agg(required.column_name,', ' ORDER BY required.column_name) INTO v_missing_columns
  FROM unnest(ARRAY['package_id','cloudinary_public_id','secure_url','alt_text','image_type','sort_order']) AS required(column_name)
  WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns AS actual
    WHERE actual.table_schema='public' AND actual.table_name='package_images' AND actual.column_name=required.column_name);
  IF v_missing_columns IS NOT NULL THEN
    RAISE EXCEPTION 'public.package_images is missing required columns: %.',v_missing_columns;
  END IF;
END;
$verify_schema$;
CREATE OR REPLACE FUNCTION public.save_admin_package_images(p_package_id uuid,p_images jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
DECLARE
  v_image public.package_images%ROWTYPE;
  v_image_json jsonb;
  v_saved_images jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.admin_users WHERE user_id=auth.uid()) THEN
    RAISE EXCEPTION USING errcode='42501',message='Only authorized administrators can save package images.';
  END IF;
  IF p_package_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.packages WHERE id=p_package_id) THEN
    RAISE EXCEPTION USING errcode='P0002',message='The package for these images was not found.';
  END IF;
  IF p_images IS NULL OR jsonb_typeof(p_images)<>'array' THEN
    RAISE EXCEPTION USING errcode='22023',message='Package images must be a JSON array.';
  END IF;
  IF (SELECT count(*) FROM jsonb_to_recordset(p_images) AS image(image_type text) WHERE image.image_type='cover')>1 THEN
    RAISE EXCEPTION USING errcode='22023',message='A package can have only one cover image.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_images) AS image(
      cloudinary_public_id text,secure_url text,alt_text text,image_type text,sort_order integer)
    WHERE nullif(btrim(image.cloudinary_public_id),'') IS NULL OR nullif(btrim(image.secure_url),'') IS NULL
      OR image.secure_url NOT LIKE 'https://%' OR image.image_type IS NULL
      OR image.image_type NOT IN ('cover','gallery') OR image.sort_order IS NULL OR image.sort_order<0
      OR (image.image_type='cover' AND image.sort_order<>0)) THEN
    RAISE EXCEPTION USING errcode='22023',message='Package image records contain invalid values.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_images) AS image(image_type text,sort_order integer)
      GROUP BY image.image_type,image.sort_order HAVING count(*)>1)
    OR EXISTS (SELECT 1 FROM jsonb_to_recordset(p_images) AS image(cloudinary_public_id text)
      GROUP BY image.cloudinary_public_id HAVING count(*)>1) THEN
    RAISE EXCEPTION USING errcode='22023',message='Package images must have unique IDs and ordering.';
  END IF;
  DELETE FROM public.package_images WHERE package_id=p_package_id;
  FOR v_image_json IN SELECT item.value FROM jsonb_array_elements(p_images) AS item(value) LOOP
    v_image := jsonb_populate_record(NULL::public.package_images,v_image_json);
    INSERT INTO public.package_images(package_id,cloudinary_public_id,secure_url,alt_text,image_type,sort_order)
    VALUES (p_package_id,btrim(v_image.cloudinary_public_id),btrim(v_image.secure_url),
      coalesce(nullif(btrim(v_image.alt_text),''),'Package image'),v_image.image_type,v_image.sort_order);
  END LOOP;
  SELECT coalesce(jsonb_agg(to_jsonb(image) ORDER BY image.image_type,image.sort_order),'[]'::jsonb)
  INTO v_saved_images FROM public.package_images AS image WHERE image.package_id=p_package_id;
  RETURN jsonb_build_object('package_id',p_package_id,'images',v_saved_images);
END;
$function$;
REVOKE ALL ON FUNCTION public.save_admin_package_images(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_admin_package_images(uuid,jsonb) TO authenticated;

-- 20261212010000_package_departures_and_optimistic_saves.sql | legacy dependencies


do $verify_package_schema$
begin
  if to_regclass('public.packages') is null
    or to_regclass('public.itinerary_days') is null
    or to_regclass('public.admin_users') is null
    or to_regclass('public.destinations') is null
    or to_regclass('public.package_images') is null then
    raise exception 'Required package, itinerary, administrator, destination, or package-image tables do not exist.';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'packages'
      and column_name = 'updated_at'
  ) then
    raise exception 'public.packages.updated_at is required for stale-edit protection.';
  end if;

  if to_regprocedure(
    'public.save_admin_package_with_itinerary(uuid,uuid,text,text,text,text,text,numeric,text,integer,integer,text[],text[],text,boolean,text,text[],text[],text,jsonb)'
  ) is null then
    raise exception 'The existing package-save RPC is required before applying this migration.';
  end if;

  if to_regprocedure('public.save_admin_package_images(uuid,jsonb)') is null then
    raise exception 'The existing package-image RPC is required before applying this migration.';
  end if;
end;
$verify_package_schema$;

update public.packages
set updated_at = now()
where updated_at is null;

alter table public.packages
  alter column updated_at set default now(),
  alter column updated_at set not null;

alter table public.destinations
  add column if not exists updated_at timestamptz not null default now();

update public.destinations
set updated_at = now()
where updated_at is null;

alter table public.destinations
  alter column updated_at set default now(),
  alter column updated_at set not null;

revoke insert, update, delete on public.packages from public, anon, authenticated;
revoke insert, update, delete on public.itinerary_days from public, anon, authenticated;
revoke insert, update, delete on public.package_images from public, anon, authenticated;
revoke update, delete on public.destinations from public, anon, authenticated;

create table public.package_departures (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references public.packages(id) on delete cascade,
  departure_date date not null,
  status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint package_departures_package_date_uidx unique (package_id, departure_date),
  constraint package_departures_status_check
    check (status is null or status in ('available', 'limited_seats', 'fully_booked'))
);

alter table public.package_departures enable row level security;
revoke insert, update, delete on public.package_departures from public, anon, authenticated, service_role;

create policy package_departures_public_read
  on public.package_departures
  for select
  to anon, authenticated
  using (
    exists (
      select 1
      from public.packages as package
      join public.destinations as destination on destination.id = package.destination_id
      where package.id = package_departures.package_id
        and package.status = 'published'
        and destination.is_published = true
    )
  );

create policy package_departures_admin_read
  on public.package_departures
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.admin_users as administrator
      where administrator.user_id = auth.uid()
    )
  );

grant select on public.package_departures to anon, authenticated;

alter function public.save_admin_package_with_itinerary(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) rename to save_admin_package_with_itinerary_unchecked;

revoke all on function public.save_admin_package_with_itinerary_unchecked(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) from public, anon, authenticated, service_role;

create function public.save_admin_package_with_itinerary_v2(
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

create function public.save_admin_package_with_itinerary(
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
  p_itinerary jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save packages.';
  end if;

  raise exception using errcode = '55000', message = 'This Admin Panel uses an unversioned package save. Refresh the updated Admin Panel before saving.';
end;
$function$;

revoke all on function public.save_admin_package_with_itinerary(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.save_admin_package_with_itinerary(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) to authenticated;

create function public.set_admin_package_status(
  p_package_id uuid,
  p_status text,
  p_expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_current_updated_at timestamptz;
  v_package public.packages%rowtype;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can update package status.';
  end if;

  if p_status is null or p_status not in ('draft', 'published', 'archived') then
    raise exception using errcode = '22023', message = 'Package status must be draft, published or archived.';
  end if;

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

  update public.packages
  set status = p_status,
      updated_at = greatest(clock_timestamp(), v_current_updated_at + interval '1 microsecond')
  where id = p_package_id
  returning * into v_package;

  return jsonb_build_object('package', to_jsonb(v_package));
end;
$function$;

revoke all on function public.set_admin_package_status(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.set_admin_package_status(uuid, text, timestamptz)
  to authenticated;

create function public.update_admin_destination(
  p_destination_id uuid,
  p_name text,
  p_slug text,
  p_description text,
  p_cover_image_url text,
  p_is_published boolean,
  p_expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_current_updated_at timestamptz;
  v_destination public.destinations%rowtype;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can update destinations.';
  end if;

  if nullif(btrim(p_name), '') is null or nullif(btrim(p_slug), '') is null then
    raise exception using errcode = '22023', message = 'Destination name and slug are required.';
  end if;

  select destination.updated_at
  into v_current_updated_at
  from public.destinations as destination
  where destination.id = p_destination_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'The destination to update was not found.';
  end if;

  if p_expected_updated_at is null
    or v_current_updated_at is distinct from p_expected_updated_at then
    raise exception using errcode = '40001', message = 'This destination changed after you opened the editor. Reload the latest destination before saving again.';
  end if;

  update public.destinations
  set name = btrim(p_name),
      slug = btrim(p_slug),
      description = p_description,
      cover_image_url = p_cover_image_url,
      is_published = coalesce(p_is_published, false),
      updated_at = greatest(clock_timestamp(), v_current_updated_at + interval '1 microsecond')
  where id = p_destination_id
  returning * into v_destination;

  return jsonb_build_object('destination', to_jsonb(v_destination));
end;
$function$;

revoke all on function public.update_admin_destination(uuid, text, text, text, text, boolean, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.update_admin_destination(uuid, text, text, text, text, boolean, timestamptz)
  to authenticated;

create function public.delete_admin_destination(
  p_destination_id uuid,
  p_expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_current_updated_at timestamptz;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can delete destinations.';
  end if;

  select destination.updated_at
  into v_current_updated_at
  from public.destinations as destination
  where destination.id = p_destination_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'The destination to delete was not found.';
  end if;

  if p_expected_updated_at is null
    or v_current_updated_at is distinct from p_expected_updated_at then
    raise exception using errcode = '40001', message = 'This destination changed after you opened the editor. Reload the latest destination before deleting.';
  end if;

  if exists (
    select 1
    from public.packages
    where destination_id = p_destination_id
  ) then
    raise exception using errcode = '23503', message = 'This destination has packages assigned to it. Reassign or archive those packages before deleting it.';
  end if;

  delete from public.destinations
  where id = p_destination_id;

  return jsonb_build_object('id', p_destination_id);
end;
$function$;

revoke all on function public.delete_admin_destination(uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.delete_admin_destination(uuid, timestamptz)
  to authenticated;

alter function public.save_admin_package_images(uuid, jsonb)
  rename to save_admin_package_images_unchecked;

revoke all on function public.save_admin_package_images_unchecked(uuid, jsonb)
  from public, anon, authenticated, service_role;

create function public.save_admin_package_images_v2(
  p_package_id uuid,
  p_images jsonb,
  p_expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_current_updated_at timestamptz;
  v_updated_at timestamptz;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save package images.';
  end if;

  select package.updated_at
  into v_current_updated_at
  from public.packages as package
  where package.id = p_package_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'The package for these images was not found.';
  end if;

  if p_expected_updated_at is null
    or v_current_updated_at is distinct from p_expected_updated_at then
    raise exception using errcode = '40001', message = 'This package changed after you opened the editor. Reload the latest package before saving again.';
  end if;

  perform public.save_admin_package_images_unchecked(p_package_id, p_images);

  update public.packages
  set updated_at = greatest(clock_timestamp(), v_current_updated_at + interval '1 microsecond')
  where id = p_package_id
  returning updated_at into v_updated_at;

  return jsonb_build_object('package_id', p_package_id, 'updated_at', v_updated_at);
end;
$function$;

revoke all on function public.save_admin_package_images_v2(uuid, jsonb, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.save_admin_package_images_v2(uuid, jsonb, timestamptz)
  to authenticated;

create function public.save_admin_package_images(
  p_package_id uuid,
  p_images jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth, pg_temp
as $function$
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save package images.';
  end if;

  raise exception using errcode = '55000', message = 'This Admin Panel uses an unversioned image save. Refresh the updated Admin Panel before saving.';
end;
$function$;

revoke all on function public.save_admin_package_images(uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.save_admin_package_images(uuid, jsonb)
  to authenticated;


-- 20261219010000_fixed_departure_batches.sql | corrected batch migration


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
SELECT 'Batch setup complete' AS result,
       to_regclass('public.package_batches') IS NOT NULL AS batches_ready,
       enabled AS automatic_sync_enabled, activated_at
FROM customer_enquiry_private.zoho_crm_auto_sync_control WHERE singleton;
