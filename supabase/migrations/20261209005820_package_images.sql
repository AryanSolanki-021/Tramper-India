begin;

do $verify_schema$
declare
  v_missing_columns text;
begin
  if to_regclass('public.package_images') is null then
    raise exception 'Required table public.package_images does not exist.';
  end if;

  select string_agg(required.column_name, ', ' order by required.column_name)
  into v_missing_columns
  from unnest(array[
    'package_id',
    'cloudinary_public_id',
    'secure_url',
    'alt_text',
    'image_type',
    'sort_order'
  ]) as required(column_name)
  where not exists (
    select 1
    from information_schema.columns as actual
    where actual.table_schema = 'public'
      and actual.table_name = 'package_images'
      and actual.column_name = required.column_name
  );

  if v_missing_columns is not null then
    raise exception 'public.package_images is missing required columns: %.', v_missing_columns;
  end if;
end;
$verify_schema$;

create or replace function public.save_admin_package_images(
  p_package_id uuid,
  p_images jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, public, auth, pg_temp
as $function$
declare
  v_image public.package_images%rowtype;
  v_image_json jsonb;
  v_saved_images jsonb;
begin
  if auth.uid() is null or not exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'Only authorized administrators can save package images.';
  end if;

  if p_package_id is null or not exists (
    select 1 from public.packages where id = p_package_id
  ) then
    raise exception using errcode = 'P0002', message = 'The package for these images was not found.';
  end if;
  if p_images is null or jsonb_typeof(p_images) <> 'array' then
    raise exception using errcode = '22023', message = 'Package images must be a JSON array.';
  end if;
  if (
    select count(*)
    from jsonb_to_recordset(p_images) as image(image_type text)
    where image.image_type = 'cover'
  ) > 1 then
    raise exception using errcode = '22023', message = 'A package can have only one cover image.';
  end if;
  if exists (
    select 1
    from jsonb_to_recordset(p_images) as image(
      cloudinary_public_id text,
      secure_url text,
      alt_text text,
      image_type text,
      sort_order integer
    )
    where nullif(btrim(image.cloudinary_public_id), '') is null
      or nullif(btrim(image.secure_url), '') is null
      or image.secure_url not like 'https://%'
      or image.image_type is null
      or image.image_type not in ('cover', 'gallery')
      or image.sort_order is null
      or image.sort_order < 0
      or (image.image_type = 'cover' and image.sort_order <> 0)
  ) then
    raise exception using errcode = '22023', message = 'Package image records contain invalid values.';
  end if;
  if exists (
    select image.image_type, image.sort_order
    from jsonb_to_recordset(p_images) as image(image_type text, sort_order integer)
    group by image.image_type, image.sort_order
    having count(*) > 1
  ) or exists (
    select image.cloudinary_public_id
    from jsonb_to_recordset(p_images) as image(cloudinary_public_id text)
    group by image.cloudinary_public_id
    having count(*) > 1
  ) then
    raise exception using errcode = '22023', message = 'Package images must have unique IDs and ordering.';
  end if;

  delete from public.package_images
  where package_id = p_package_id;

  for v_image_json in
    select item.value from jsonb_array_elements(p_images) as item(value)
  loop
    v_image := jsonb_populate_record(null::public.package_images, v_image_json);
    insert into public.package_images (
      package_id,
      cloudinary_public_id,
      secure_url,
      alt_text,
      image_type,
      sort_order
    ) values (
      p_package_id,
      btrim(v_image.cloudinary_public_id),
      btrim(v_image.secure_url),
      coalesce(nullif(btrim(v_image.alt_text), ''), 'Package image'),
      v_image.image_type,
      v_image.sort_order
    );
  end loop;

  select coalesce(jsonb_agg(to_jsonb(image) order by image.image_type, image.sort_order), '[]'::jsonb)
  into v_saved_images
  from public.package_images as image
  where image.package_id = p_package_id;

  return jsonb_build_object('package_id', p_package_id, 'images', v_saved_images);
end;
$function$;

revoke all on function public.save_admin_package_images(uuid, jsonb) from public;
grant execute on function public.save_admin_package_images(uuid, jsonb) to authenticated;

commit;
