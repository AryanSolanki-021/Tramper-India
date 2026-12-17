# sync-customer-enquiries-to-zoho

Server-only worker for synchronizing `customer_enquiries` to Zoho CRM Leads. It is separate from the public enquiry-submission function and never exposes Zoho credentials to the React app.

## Required Supabase secrets

Set these in the Supabase project's Edge Function secrets, not in Vite environment variables:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `ZOHO_CLIENT_ID`
- `ZOHO_CLIENT_SECRET`
- `ZOHO_REFRESH_TOKEN`
- `ZOHO_API_DOMAIN` — must be exactly `https://www.zohoapis.in`. The OAuth endpoint is fixed to `https://accounts.zoho.in/oauth/v2/token`; the refresh response's API domain is checked against this configured domain.
- `ZOHO_SYNC_INVOCATION_SECRET` — independently generated high-entropy secret, at least 32 characters. Callers must send it as `Authorization: Bearer <secret>`. Do not reuse the Zoho refresh token.
- `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY` — independent random secret of at least 32 characters, required by both Zoho worker functions to encrypt cached OAuth access tokens before storing them in the private database cache. Rotate only with automatic sync paused and the old cache cleared.
- `ZOHO_LEADS_LAYOUT_ID` — ID of the intended active Leads layout in the target Zoho account.
- `ZOHO_SYNC_ALLOWED_ENQUIRY_IDS` — comma-separated UUIDs of synthetic test enquiries only. Explicit `dry_run` and `sync` requests are denied unless every ID is in this list.

Do not set `ZOHO_SYNC_ALLOW_BATCH=true`; startup fails closed if it is enabled. Manual batch processing remains disabled. The manual function has no Cron schedule; automatic scheduling is separate and opt-in below.

The function is configured with `verify_jwt = false` because scheduler-to-function requests use the separate invocation secret rather than a user JWT. It has no CORS headers and rejects requests without that secret. Keep this secret private; do not invoke the function from the browser. The service-role key and all Zoho secrets remain server-side.

## Manual worker preparation

Before any `sync` request:

1. For initial manual-worker validation, use a development Supabase project and a personal Zoho demo account with synthetic customer data. Production activation must use the client's approved Zoho account and production Supabase project.
2. Use an existing active Leads layout; do not create a custom field or layout. Configure its existing layout ID as `ZOHO_LEADS_LAYOUT_ID`.
3. Give the OAuth grant these least-privilege scopes:
   - `ZohoCRM.modules.leads.CREATE` — create Leads.
   - `ZohoCRM.settings.fields.READ` — read standard/custom field metadata.
   - `ZohoCRM.settings.layouts.READ` — read layout-required fields and picklists.
4. Zoho v8's list-layouts response includes each layout's `sections[].fields`, including layout-specific `required` flags and picklist values; field metadata supplies API-create permissions and system-mandatory flags. The worker selects the configured layout by exact ID and makes a layout-by-ID request only when the list response omits section field details.
5. For a `sync` call, the worker first claims only the allowlisted enquiry in `claimed` state, then reads field and layout metadata before sending any Lead-creation request. Immediately before the create call, a fenced RPC durably changes the state to `request_started`. It verifies writable standard fields, mandatory fields and actual layout picklist values; it fails closed if the layout requires a field it cannot map. Definite temporary pre-create failures return the enquiry to bounded retry scheduling.
6. The previous setup notes required `ZohoCRM.modules.leads.ALL` and `ZohoCRM.settings.layouts.READ`, which did not include field metadata access. The existing refresh token's scopes cannot be inspected here. Replace it with a newly authorized refresh token carrying the three scopes above unless you have independently confirmed it already includes `ZohoCRM.settings.fields.READ`. Never paste a token into source control, chat, logs, or the browser.
7. Put only synthetic enquiry UUIDs in `ZOHO_SYNC_ALLOWED_ENQUIRY_IDS`. Run `dry_run` first; it reads metadata and selected pending rows without claiming them or creating a Lead.

The worker sends `trigger: []`, so Zoho workflows are not triggered by these API writes. Change that only after separately reviewing demo-account automation side effects.

## Automatic synchronization (opt-in)

Automatic processing uses the separate `sync-new-customer-enquiries-to-zoho` Edge Function. It does not change this manual endpoint, its allowlist, or its disabled batch mode. The automatic endpoint requires its own `ZOHO_AUTO_SYNC_INVOCATION_SECRET` (at least 32 characters), plus the existing server-side Supabase and Zoho secrets. Configure the same auto invocation secret for `submit-customer-enquiry` and the scheduled recovery caller. Set the same `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY` for both Zoho worker functions. Never put either secret in Vite variables or browser requests.

The migration `20261218010000_zoho_automatic_sync.sql` creates a private control row with immutable first `activated_at` and separate `enabled = false`; automatic synchronization remains disabled until an authorized operator activates it. The insert trigger marks only rows inserted after first activation as `crm_auto_sync_eligible`; historical/demo rows stay ineligible. During a temporary pause, new enquiries are stored normally and marked eligible, but not synchronized; after re-enabling, both those rows and previously pending eligible rows are picked up by recovery. Never clear or replace `activated_at`. The database claim RPC also filters by activation time, eligibility, pending/due state, existing lease/attempt limits, and `zoho_lead_id IS NULL`. Concurrent workers use the existing `SKIP LOCKED` claim. An uncertain create outcome remains `reconciliation_required` and is not retried.

The workers share one database-coordinated token cache. OAuth access tokens are encrypted with AES-GCM in the Edge Function before persistence; only ciphertext, expiry, and a short refresh lease are stored. Workers reuse cached tokens only when they remain valid for more than 120 seconds. A database lease coordinates refreshes across Edge Function instances; it expires after 30 seconds if a worker fails. Configure a separate high-entropy `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY` (at least 32 characters) in both Zoho worker functions. Never log tokens or ciphertext. If rotating this key, pause automatic sync, clear the token cache using the privileged SQL editor, update both worker secrets, then resume.

### Deployment and activation

1. In staging, apply `20261210030000_customer_enquiries.sql`, then `20261211010000_zoho_crm_sync.sql`, then `20261218010000_zoho_automatic_sync.sql` (skip migrations already applied).
2. Set `ZOHO_AUTO_SYNC_INVOCATION_SECRET` for `submit-customer-enquiry` and `sync-new-customer-enquiries-to-zoho`, and `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY` for both Zoho worker functions. Preserve all existing client Zoho/Supabase secrets and manual `ZOHO_SYNC_INVOCATION_SECRET`/allowlist.
3. Deploy `submit-customer-enquiry`, `sync-customer-enquiries-to-zoho`, and `sync-new-customer-enquiries-to-zoho`.
4. Configure Supabase Cron (or a trusted scheduler) to POST every five minutes (`*/5 * * * *`) to `<SUPABASE_URL>/functions/v1/sync-new-customer-enquiries-to-zoho`, with `Authorization: Bearer <ZOHO_AUTO_SYNC_INVOCATION_SECRET>`, `Content-Type: application/json`, and body `{"mode":"recover"}`. Store the secret in Vault/scheduler secret store, not SQL source or URL. New enquiries still send an immediate server-to-server trigger from the submit function. For Supabase Cron, first store the secret in Vault as `zoho_auto_sync_invocation_secret`, then schedule:

   ```sql
   SELECT cron.schedule(
     'zoho-auto-sync-recovery',
     '*/5 * * * *',
     $$
     SELECT net.http_post(
       url := '<SUPABASE_URL>/functions/v1/sync-new-customer-enquiries-to-zoho',
       headers := jsonb_build_object(
         'Content-Type', 'application/json',
         'Authorization', 'Bearer ' || (
           SELECT decrypted_secret
           FROM vault.decrypted_secrets
           WHERE name = 'zoho_auto_sync_invocation_secret'
         ),
         'apikey', '<PUBLIC_ANON_OR_PUBLISHABLE_KEY>'
       ),
       body := '{"mode":"recover"}'::jsonb
     );
     $$
   );
   ```

   Include `apikey` only if the gateway requires it, and use only a public anon/publishable key—never the service-role key.
5. After verifying the scheduler and functions in staging, perform first activation with a privileged database session:

   ```sql
   UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
   SET activated_at = COALESCE(activated_at, clock_timestamp()),
       enabled = true
   WHERE singleton;
   ```

   The first activation timestamp is retained permanently. Historical rows created before it remain excluded.
6. Submit one synthetic website enquiry. Verify it is stored first, then reaches `crm_status = 'synced'`, `crm_sync_state = 'synced'`, and a non-null `zoho_lead_id`. If Zoho is unavailable, storage still succeeds; retryable failures are handled by recovery. Resolve uncertain outcomes through the existing UUID-based manual reconciliation process.

### Disable / rollback

Disable the Cron job first, then pause automatic claims:

```sql
UPDATE customer_enquiry_private.zoho_crm_auto_sync_control
SET enabled = false
WHERE singleton;
```

This pauses new claims but does not cancel an already-running claim. Enquiries submitted during the pause remain stored and eligible for recovery after re-enabling. Resume by setting only `enabled = true`; `activated_at` is immutable after first activation and must never be cleared or replaced. Allow active leases to finish or expire and inspect `request_started` rows for reconciliation before removing secrets/functions. Do not reset attempt counts or delete enquiries. The restricted manual endpoint remains allowlisted. The migration does not create or activate a schedule.

Before rotating `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY`, pause the schedule and all manual/automatic sync invocations, allow in-flight work to finish, and clear the encrypted cache with a privileged session:

```sql
UPDATE customer_enquiry_private.zoho_access_token_cache
SET encrypted_access_token = NULL,
    expires_at = NULL,
    refresh_claim_token = NULL,
    refresh_claimed_until = NULL
WHERE singleton;
```

Set the new identical key on both Zoho worker functions before resuming.

Supabase Cron/`pg_net` is the only additional service requirement; no paid external dependency is introduced. A five-minute schedule makes 288 recovery invocations per day plus immediate triggers per new enquiry. These use project Cron/Edge Function quotas and may incur plan-dependent costs; each processed enquiry also uses Zoho API calls. New secrets: `ZOHO_AUTO_SYNC_INVOCATION_SECRET` and `ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY`.

## Request contract

Requests are POST JSON, max 8 KiB:

Every request must include `Authorization: Bearer <ZOHO_SYNC_INVOCATION_SECRET>`. If the Supabase gateway requires an `apikey` header, use the project's public publishable/anon key; it is not the worker authorization credential. Never call this endpoint from the public website.

```json
{ "mode": "dry_run", "enquiryIds": ["<synthetic-enquiry-uuid>"] }
```

```json
{ "mode": "sync", "enquiryIds": ["<allowlisted-synthetic-enquiry-uuid>"] }
```

Both selected modes support at most five IDs per call. `dry_run` returns readiness and API field names, never customer values. `sync` claims only allowlisted pending rows and creates Leads. `batch` is always rejected.

```json
{ "mode": "batch", "limit": 5 }
```

This manual worker supports only allowlisted per-ID calls and never runs on a schedule. Automatic scheduling is handled only by the separate opt-in endpoint described above.

## Mapping and reconciliation

- `full_name` → standard `Last_Name`; if `First_Name` is writable on the selected layout, the first token goes to `First_Name` and the remaining name goes to `Last_Name`. A single-token name remains in `Last_Name`.
- `mobile_number` → standard `Mobile`; `Email` is sent only when provided.
- Package, expected travel date, traveller count, message, full name, source attribution and the Supabase enquiry UUID → standard `Description`.
- `Lead_Source = Website` and `Lead_Status = Not Contacted` are sent only when the selected layout's actual picklists contain those values. If either is mandatory but unsupported, preflight fails without creating a Lead.
- `Company = Individual Traveller` is sent only when the selected layout requires it.

The worker uses Zoho's `POST /crm/v8/Leads` create endpoint. It does not use upsert, email/mobile duplicate matching, a custom external-ID field or automatic duplicate prevention. Repeated enquiries from the same person are separate Leads. The UUID in `Description` is the manual search key; exactly-once delivery is not claimed.

The pending migration retains the lease/fencing model and adds explicit `crm_sync_state` transitions: `not_started` → `claimed` → `request_started` → `synced` or `reconciliation_required`. A crash with an expired `claimed` lease is safe to retry because the durable create-start marker was never recorded. A crash with an expired `request_started` lease is moved to `reconciliation_required`; it is never automatically sent again. This marker is written just before calling Zoho, so a crash between marking and making the HTTP call is conservatively held for manual review. A confirmed successful response moves the row to `synced` only when the unexpired fencing token matches. Definite temporary pre-create failures use bounded jittered backoff and stop after eight attempts. After create starts, only an explicit Zoho response-level `TOO_MANY_REQUESTS` code is treated as a definitive rejection; HTTP 429 by itself is ambiguous. Rate-limit rejections retry only while within the attempt budget; the eighth attempt and the one operator-authorized ninth attempt become terminal. Auth and validation rejections are terminal, while network/timeouts, server errors, malformed/lost responses, unexpected multi-status responses, and a lost Supabase completion response require reconciliation.

The CRM migration backfills existing synced rows to `crm_sync_state = 'synced'` and existing `zoho_response_unconfirmed` failures to `reconciliation_required`. The historical `crm_attempt_count` is never reset. An authorized operator may grant one retry per enquiry at any attempt count; if granted at the normal eight-attempt limit, it permits exactly one additional attempt. The retry count and each manual resolution are recorded in the private reconciliation audit table. A second authorization is rejected, preventing a manual retry loop. The migrations do not delete records, mark uncertain records synced, or synchronize them automatically. Automatic recovery is restricted to the immutable activation boundary and eligible rows; manual recovery remains allowlist-scoped.

For manual-only deployments, the retry timestamp and attempt limit are enforced by the RPC, but retry execution requires another authorized manual invocation once the timestamp is due. Automatic recovery is available only through the separate opt-in scheduler described above.

### Manual reconciliation

1. In Supabase, find the row by UUID and confirm either `crm_sync_state = 'reconciliation_required'` with `last_crm_error = 'zoho_response_unconfirmed'`, or an expired `crm_sync_state = 'request_started'` lease. In either case verify `zoho_lead_id IS NULL`; never resolve an unexpired lease.
2. Search Zoho Leads for that exact UUID in `Description`. Do not match by email or mobile. Compare the candidate's name, phone and enquiry details with the Supabase row.
3. If exactly one matching Lead is confirmed, an authorized database operator using a privileged database session (not the service-role key) can record the Zoho Lead ID and audit note through the operator-only RPC:

   ```sql
   SELECT public.resolve_customer_enquiry_zoho_reconciliation(
     '<supabase-enquiry-uuid>'::uuid,
     'confirmed_synced',
     '<operator identifier>',
     'Found exactly one matching Lead by the exact Supabase UUID in Description.',
     '<numeric-zoho-lead-id>'
   );
   ```

   The RPC returns true only for the expected uncertain row, including a request-started row whose lease has expired. It checks the Lead ID, stores the operator and note, and transitions it to synced atomically.
4. If no Lead exists after searching the exact UUID and reviewing Zoho activity/history, the operator may explicitly authorize a retry with a documented decision:

   ```sql
   SELECT public.resolve_customer_enquiry_zoho_reconciliation(
     '<supabase-enquiry-uuid>'::uuid,
     'retry_authorized',
     '<operator identifier>',
     'Searched by exact UUID; no matching Lead or in-flight Zoho operation was found.'
   );
   ```

   This returns the row to pending; an explicit subsequent allowlisted sync invocation is required. If there are multiple candidate Leads, or the absence of a Lead cannot be established, leave it in reconciliation and investigate—do not authorize a retry.

Before deploying the worker, verify that `supabase/migrations/20261211010000_zoho_crm_sync.sql` has been applied to the target database; validate migrations in an isolated development project first. It removes direct service-role UPDATE grants and exposes only narrow claim/start/complete/fail RPCs to `service_role`; each is `SECURITY DEFINER`, owned by `postgres`, has a fixed search path, and is not executable by `anon` or `authenticated`. The reconciliation RPC is additionally not executable by `service_role`; it is for a privileged database operator only.

## Local checks and limitations

`npm test` includes synthetic tests for standard-field mapping, selected-ID safeguards, dry-run behavior, automatic success/retry, encrypted token reuse, expiry and concurrent refresh coordination. `supabase/tests/customer_enquiries_security.sql` and `supabase/tests/zoho_automatic_sync.sql` add rollback-only lifecycle, access-control, pause/re-enable, enquiries submitted during pauses, historical-row, existing-Lead-ID and database token-lease checks. Run SQL tests only on a fresh local/disposable database after migrations; `zoho_automatic_sync.sql` expects the activation control row to be unactivated at test start. For example, run `supabase start`, `supabase db reset`, then in PowerShell run `psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -v ON_ERROR_STOP=1 -f supabase/tests/customer_enquiries_security.sql` and the same command with `zoho_automatic_sync.sql`. Tests do not contact Zoho. Never run these SQL tests or migrations against production.
