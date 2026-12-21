-- Reproduce the column grants already applied in Singapore on 19 Dec 2026.
-- Requires the fixed departure migration. Reapplying these grants is safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
GRANT SELECT (id, slug, name, departure_type, price, price_basis, destination_id, status)
  ON public.packages TO service_role;
GRANT SELECT (id, is_published)
  ON public.destinations TO service_role;
GRANT SELECT (id, package_id, departure_date, return_date, price_override)
  ON public.package_batches TO service_role;
COMMIT;
