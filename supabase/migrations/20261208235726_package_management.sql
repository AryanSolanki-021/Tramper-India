begin;

alter table public.packages
  add column if not exists category text,
  add column if not exists short_description text,
  add column if not exists price_basis text,
  add column if not exists notes text[] not null default '{}',
  add column if not exists pricing_terms text,
  add column if not exists cover_image_url text,
  add column if not exists gallery_image_urls text[] not null default '{}';

do $migration$
begin
  if exists (
    select 1
    from public.itinerary_days
    group by package_id, day_number
    having count(*) > 1
  ) then
    raise exception 'Cannot add itinerary day uniqueness: duplicate package_id/day_number rows already exist.';
  end if;
end
$migration$;

create unique index if not exists itinerary_days_package_day_number_uidx
  on public.itinerary_days (package_id, day_number);

alter table public.itinerary_days
  alter column id set default gen_random_uuid();

create or replace function public.save_admin_package_with_itinerary(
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
security invoker
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_package public.packages%rowtype;
  v_status public.packages.status%type;
  v_itinerary jsonb;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save packages.';
  end if;

  if nullif(btrim(p_name), '') is null then
    raise exception using errcode = '22023', message = 'Package name is required.';
  end if;
  if p_destination_id is null then
    raise exception using errcode = '22023', message = 'A destination is required.';
  end if;
  if nullif(btrim(p_slug), '') is null then
    raise exception using errcode = '22023', message = 'Package slug is required.';
  end if;
  if p_status is null or p_status not in ('draft', 'published', 'archived') then
    raise exception using errcode = '22023', message = 'Package status must be draft, published or archived.';
  end if;
  select package_record.status
  into v_status
  from jsonb_populate_record(
    null::public.packages,
    jsonb_build_object('status', p_status)
  ) as package_record;
  if p_itinerary is null or jsonb_typeof(p_itinerary) <> 'array' then
    raise exception using errcode = '22023', message = 'Itinerary must be a JSON array.';
  end if;
  if exists (
    select 1
    from jsonb_to_recordset(p_itinerary) as day(day_number integer, title text, description text, overnight_location text)
    where day.day_number is null
      or day.day_number < 1
      or nullif(btrim(day.title), '') is null
      or nullif(btrim(day.description), '') is null
  ) then
    raise exception using errcode = '22023', message = 'Every itinerary day requires a positive day number, title and description.';
  end if;
  if exists (
    select day.day_number
    from jsonb_to_recordset(p_itinerary) as day(day_number integer, title text, description text, overnight_location text)
    group by day.day_number
    having count(*) > 1
  ) then
    raise exception using errcode = '23505', message = 'Itinerary day numbers must be unique within a package.';
  end if;

  if p_package_id is null then
    insert into public.packages (
      destination_id,
      name,
      slug,
      description,
      short_description,
      category,
      price,
      price_basis,
      duration_days,
      duration_nights,
      inclusions,
      exclusions,
      status,
      is_featured,
      notes,
      pricing_terms,
      cover_image_url,
      gallery_image_urls,
      updated_at
    ) values (
      p_destination_id,
      btrim(p_name),
      btrim(p_slug),
      p_description,
      p_short_description,
      p_category,
      p_price,
      p_price_basis,
      p_duration_days,
      p_duration_nights,
      coalesce(p_inclusions, '{}'::text[]),
      coalesce(p_exclusions, '{}'::text[]),
      v_status,
      coalesce(p_is_featured, false),
      coalesce(p_notes, '{}'::text[]),
      p_pricing_terms,
      p_cover_image_url,
      coalesce(p_gallery_image_urls, '{}'::text[]),
      now()
    )
    returning * into v_package;
  else
    update public.packages
    set destination_id = p_destination_id,
        name = btrim(p_name),
        slug = btrim(p_slug),
        description = p_description,
        short_description = p_short_description,
        category = p_category,
        price = p_price,
        price_basis = p_price_basis,
        duration_days = p_duration_days,
        duration_nights = p_duration_nights,
        inclusions = coalesce(p_inclusions, '{}'::text[]),
        exclusions = coalesce(p_exclusions, '{}'::text[]),
        status = v_status,
        is_featured = coalesce(p_is_featured, false),
        notes = coalesce(p_notes, '{}'::text[]),
        pricing_terms = p_pricing_terms,
        cover_image_url = p_cover_image_url,
        gallery_image_urls = coalesce(p_gallery_image_urls, '{}'::text[]),
        updated_at = now()
    where id = p_package_id
    returning * into v_package;

    if not found then
      raise exception using errcode = 'P0002', message = 'The package to update was not found.';
    end if;
  end if;

  delete from public.itinerary_days
  where package_id = v_package.id;

  insert into public.itinerary_days (
    package_id,
    day_number,
    title,
    description,
    overnight_location
  )
  select
    v_package.id,
    day.day_number,
    btrim(day.title),
    btrim(day.description),
    nullif(btrim(day.overnight_location), '')
  from jsonb_to_recordset(p_itinerary) as day(day_number integer, title text, description text, overnight_location text);

  select coalesce(jsonb_agg(to_jsonb(day) order by day.day_number), '[]'::jsonb)
  into v_itinerary
  from public.itinerary_days as day
  where day.package_id = v_package.id;

  return jsonb_build_object('package', to_jsonb(v_package), 'itinerary', v_itinerary);
end;
$function$;

revoke all on function public.save_admin_package_with_itinerary(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) from public;

grant execute on function public.save_admin_package_with_itinerary(
  uuid, uuid, text, text, text, text, text, numeric, text, integer, integer,
  text[], text[], text, boolean, text, text[], text[], text, jsonb
) to authenticated;

commit;
