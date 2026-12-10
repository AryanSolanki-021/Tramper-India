-- Operator-run maintenance only; never invoked by enquiry requests.
-- Run as the database owner. Repeat while rows are deleted if the backlog exceeds this batch.
BEGIN;

WITH expired_rows AS (
  SELECT ctid
  FROM customer_enquiry_private.customer_enquiry_rate_limits
  WHERE window_started_at < clock_timestamp() - interval '24 hours'
  ORDER BY window_started_at
  LIMIT 10000
  FOR UPDATE SKIP LOCKED
)
DELETE FROM customer_enquiry_private.customer_enquiry_rate_limits AS limits
USING expired_rows
WHERE limits.ctid = expired_rows.ctid;

COMMIT;
