# submit-customer-enquiry

Public website endpoint for validated customer enquiry storage. It never calls Zoho directly; after a new insert it may best-effort invoke the separate server-only Zoho worker.

## Required configuration

Configure these only in the Supabase Edge Function's server-side secret store:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_ANON_KEY` - optional public anon key used as the `apikey` header for the best-effort server-to-server Zoho worker trigger if required by the Supabase gateway. Never substitute the service-role key.
- `ENQUIRY_ALLOWED_ORIGINS` - comma-separated exact origins, such as a local Vite origin and the eventual site origin. Do not use `*`.
- `TURNSTILE_SECRET_KEY`
- `RATE_LIMIT_HMAC_SECRET` - at least 32 characters of random high-entropy secret used to hash client IP addresses before rate-limit storage.
- `IDEMPOTENCY_HMAC_SECRET` - at least 32 characters of random high-entropy secret used to hash idempotency keys and request fingerprints. Keep this stable across deployments or outstanding retries could create a second enquiry.
- `ENQUIRY_BUSINESS_TIME_ZONE` - optional IANA timezone; defaults to `Asia/Kolkata`. Configure this to the business's calendar timezone.
- `ZOHO_AUTO_SYNC_INVOCATION_SECRET` - optional, independently generated secret of at least 32 characters. Configure it only when deploying the automatic Zoho worker; it is used for a server-to-server trigger and is never sent to the browser.

The browser also needs `VITE_TURNSTILE_SITE_KEY`. This is a public site key, not a secret. If changing the business timezone, set `VITE_ENQUIRY_BUSINESS_TIME_ZONE` to the same IANA timezone so client validation/date-picker minimum match the server. The widget submits the `customer_enquiry` action; its hostname and action are checked by the function after Cloudflare siteverify. The widget token is cleared and reset after an attempt and when Cloudflare reports expiry. Disclose the Cloudflare Turnstile third-party check in the Privacy Policy before launch. The function fails closed if the secret, token, or verification service is unavailable.

Use Cloudflare's documented test keys, synthetic enquiries, and a separate development Supabase project for initial testing. Do not set these values to the client's production project while reviewing. The production origin must be added explicitly after the final hostname is known.

## Security behavior

- `supabase/config.toml` disables Supabase JWT verification only for this endpoint so anonymous website visitors can reach it. It does not grant anonymous database access.
- The function accepts only POST JSON requests up to 16 KiB, checks the exact Origin against `ENQUIRY_ALLOWED_ORIGINS`, validates every field, and rechecks package ID + slug against a published package and published destination.
- The browser-provided source is restricted to four known labels and is attribution only. `source_page` is derived from a same-origin `Referer`; neither value is an authorization signal.
- A Turnstile token is required and verified server-side for each new request. CAPTCHA/network failures do not create an enquiry.
- A fixed-window database RPC allows at most five requests per 15 minutes per HMAC-hashed visitor IP. The database operation uses one atomic `INSERT ... ON CONFLICT ... DO UPDATE` statement, so concurrent increments cannot pass the limit independently. No raw IP is stored or logged. The handler reads the first validated address in `x-forwarded-for`, matching [Supabase's hosted Edge Function Turnstile example](https://supabase.com/docs/guides/functions/examples/cloudflare-turnstile), and ignores body-supplied IPs, `x-real-ip`, and `cf-connecting-ip`. This source is safe only when requests go through Supabase's hosted gateway and the gateway overwrites or sanitizes caller-provided forwarding headers. Keep the function behind the Supabase gateway; verify the header with a controlled staging request before opening submissions. If a custom proxy or direct path can preserve a forged first value, do not deploy until the proxy strips and reconstructs the header or another authenticated platform IP source is used. Missing or invalid metadata returns a fail-closed 503.
- The client sends an `Idempotency-Key` UUID. The database stores only its HMAC and a keyed fingerprint of the normalized seven fields and package identity; source metadata, source page and the one-time CAPTCHA token are excluded. A same-key retry with the same normalized payload returns the existing reference before consuming another rate-limit attempt. Reusing the key with a different normalized payload is rejected. Concurrent identical requests converge on the unique `idempotency_key_hash` constraint; the losing insert reads and returns the winner's accepted record. The raw idempotency key is never persisted.
- The service-role key and both HMAC secrets are read only from `Deno.env` in the Edge Function and are not part of browser configuration or responses. The service role can SELECT and INSERT enquiry rows for this endpoint, but cannot UPDATE or DELETE them through its granted table privileges. RLS denies anonymous reads/writes; authenticated SELECT is restricted to `admin_users` members. Enquiry and CRM status changes have no direct client write grant.
- `consume_customer_enquiry_rate_limit(text)` is `SECURITY DEFINER`, owned by `postgres`, has a fixed `pg_catalog, customer_enquiry_private, pg_temp` search path, and is executable only by `service_role`. The private rate-limit schema is inaccessible to API roles. Request-time calls do not delete expired rate-limit rows. A database operator may periodically run the bounded batch in `supabase/maintenance/customer_enquiry_rate_limit_cleanup.sql`; repeat until the batch deletes zero rows. Do not expose this cleanup through a public RPC or Edge Function.
- **Proposed production retention:** retain customer enquiries for 24 months from `created_at`, unless applicable law, an approved privacy policy, or a documented business/legal hold requires otherwise. Before launch, obtain privacy/legal approval and communicate the period in the Privacy Policy. Review unresolved CRM failures and legal holds before manually deleting or irreversibly anonymizing expired records. No customer enquiry is automatically deleted; create a documented, access-controlled operator review and record the disposition. The retention proposal is also recorded on the database table.
- A successful response is returned only after an insert or matching idempotent record is confirmed. New rows start with `crm_status = pending`. After a new insert, the function best-effort queues the separate server-only Zoho worker with `EdgeRuntime.waitUntil`; worker/network failures do not change the stored enquiry or submission response. A scheduled recovery invocation handles missed triggers and due retries.
- Customer data, request bodies, phone numbers, emails, and messages are not logged.

## Review and tests

The migration and function have not been applied or deployed. Review `supabase/migrations/20261210030000_customer_enquiries.sql` against the target project's live package, destination, and admin schemas before applying it to a disposable development project.

`npm test` runs the request-validation and handler tests, including malformed inputs, business-timezone date boundaries, package verification, idempotency, missing trusted IP, rate-limit and storage failures, invalid/expired CAPTCHA responses, and concurrent retry races. After applying the migration only to a local/disposable database, run `supabase/tests/customer_enquiries_security.sql` to check table privileges, non-admin RLS reads, policy presence, function owner/security/search path, private schema access, and rate-limit RPC grants. Keep the public endpoint undeployed until the migration, project isolation, allowed origins, Turnstile keys, and trusted gateway header behavior are reviewed.
