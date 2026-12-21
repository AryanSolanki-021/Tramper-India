-- Run as postgres after the migration in a disposable project. No rows returned from app tables.
BEGIN READ ONLY;
SET LOCAL ROLE service_role;
SELECT p.id, p.slug, p.name, p.departure_type, p.price, p.price_basis,
       p.destination_id, p.status, d.id, d.is_published,
       b.id, b.package_id, b.departure_date, b.return_date, b.price_override
FROM public.packages p
JOIN public.destinations d ON d.id = p.destination_id
LEFT JOIN public.package_batches b ON b.package_id = p.id
WHERE false;
RESET ROLE;
ROLLBACK;
SELECT 'PASS - service_role can read the enquiry lookup columns' AS result;
