BEGIN;

CREATE TABLE IF NOT EXISTS public.package_hotels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id uuid NOT NULL REFERENCES public.packages(id) ON DELETE CASCADE,
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  image_url text,
  nights text,
  city text,
  name text,
  is_or_similar boolean NOT NULL DEFAULT false,
  day_label text,
  meals text,
  category text,
  map_url text,
  UNIQUE (package_id, sort_order)
);

ALTER TABLE public.package_hotels ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.package_hotels FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.package_hotels TO anon, authenticated;

DROP POLICY IF EXISTS package_hotels_public_read ON public.package_hotels;
CREATE POLICY package_hotels_public_read
  ON public.package_hotels
  FOR SELECT
  TO anon, authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.packages AS package
      WHERE package.id = package_hotels.package_id
        AND package.status = 'published'
        AND EXISTS (
          SELECT 1
          FROM public.destinations AS destination
          WHERE destination.id = package.destination_id
            AND destination.is_published = true
        )
    )
    OR (
      auth.uid() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
      )
    )
  );

CREATE OR REPLACE FUNCTION public.save_admin_package_hotels(
  p_package_id uuid,
  p_hotels jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.admin_users WHERE user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only authorized administrators can save package hotels.';
  END IF;

  IF p_package_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.packages WHERE id = p_package_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'The package for these hotels was not found.';
  END IF;

  IF p_hotels IS NULL OR jsonb_typeof(p_hotels) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package hotels must be a JSON array.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_hotels) AS hotel(
      sort_order integer,
      image_url text,
      map_url text
    )
    WHERE hotel.sort_order IS NULL
      OR hotel.sort_order < 0
      OR (
        NULLIF(BTRIM(COALESCE(hotel.image_url, '')), '') IS NOT NULL
        AND BTRIM(hotel.image_url) NOT LIKE 'https://%'
      )
      OR (
        NULLIF(BTRIM(COALESCE(hotel.map_url, '')), '') IS NOT NULL
        AND BTRIM(hotel.map_url) !~* '^https?://'
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package hotel records contain invalid values.';
  END IF;

  IF EXISTS (
    SELECT hotel.sort_order
    FROM jsonb_to_recordset(p_hotels) AS hotel(sort_order integer)
    GROUP BY hotel.sort_order
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Package hotel ordering must be unique.';
  END IF;

  DELETE FROM public.package_hotels WHERE package_id = p_package_id;

  INSERT INTO public.package_hotels (
    package_id,
    sort_order,
    image_url,
    nights,
    city,
    name,
    is_or_similar,
    day_label,
    meals,
    category,
    map_url
  )
  SELECT
    p_package_id,
    hotel.sort_order,
    NULLIF(BTRIM(COALESCE(hotel.image_url, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.nights, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.city, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.name, '')), ''),
    COALESCE(hotel.is_or_similar, false),
    NULLIF(BTRIM(COALESCE(hotel.day_label, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.meals, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.category, '')), ''),
    NULLIF(BTRIM(COALESCE(hotel.map_url, '')), '')
  FROM jsonb_to_recordset(p_hotels) AS hotel(
    sort_order integer,
    image_url text,
    nights text,
    city text,
    name text,
    is_or_similar boolean,
    day_label text,
    meals text,
    category text,
    map_url text
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.save_admin_package_hotels(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_admin_package_hotels(uuid, jsonb)
  TO authenticated;

COMMIT;
