begin;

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

commit;
