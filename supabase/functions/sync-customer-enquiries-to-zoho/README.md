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
- `ZOHO_LEADS_LAYOUT_ID` — ID of the intended active Leads layout in the demo account.
- `ZOHO_SYNC_ALLOWED_ENQUIRY_IDS` — comma-separated UUIDs of synthetic test enquiries only. Explicit `dry_run` and `sync` requests are denied unless every ID is in this list.

Do not set `ZOHO_SYNC_ALLOW_BATCH=true`; startup fails closed if it is enabled. Batch processing and Cron remain disabled.

The function is configured with `verify_jwt = false` because scheduler-to-function requests use the separate invocation secret rather than a user JWT. It has no CORS headers and rejects requests without that secret. Keep this secret private; do not invoke the function from the browser. The service-role key and all Zoho secrets remain server-side.

## Demo account preparation

Before any `sync` request:

1. Use only a development Supabase project and a personal Zoho demo account with fictional customer data.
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

Do not enable batch mode or Cron for the demo. The worker currently supports only allowlisted per-ID calls; any future scheduled path requires a separate review and explicit changes.

## Mapping and reconciliation

- `full_name` → standard `Last_Name`; if `First_Name` is writable on the selected layout, the first token goes to `First_Name` and the remaining name goes to `Last_Name`. A single-token name remains in `Last_Name`.
- `mobile_number` → standard `Mobile`; `Email` is sent only when provided.
- Package, expected travel date, traveller count, message, full name, source attribution and the Supabase enquiry UUID → standard `Description`.
- `Lead_Source = Website` and `Lead_Status = Not Contacted` are sent only when the selected layout's actual picklists contain those values. If either is mandatory but unsupported, preflight fails without creating a Lead.
- `Company = Individual Traveller` is sent only when the selected layout requires it.

The worker uses Zoho's `POST /crm/v8/Leads` create endpoint. It does not use upsert, email/mobile duplicate matching, a custom external-ID field or automatic duplicate prevention. Repeated enquiries from the same person are separate Leads. The UUID in `Description` is the manual search key; exactly-once delivery is not claimed.

The pending migration retains the lease/fencing model and adds explicit `crm_sync_state` transitions: `not_started` → `claimed` → `request_started` → `synced` or `reconciliation_required`. A crash with an expired `claimed` lease is safe to retry because the durable create-start marker was never recorded. A crash with an expired `request_started` lease is moved to `reconciliation_required`; it is never automatically sent again. This marker is written just before calling Zoho, so a crash between marking and making the HTTP call is conservatively held for manual review. A confirmed successful response moves the row to `synced` only when the unexpired fencing token matches. Definite temporary pre-create failures use bounded jittered backoff and stop after eight attempts. After create starts, only an explicit Zoho response-level `TOO_MANY_REQUESTS` code is treated as a definitive rejection; HTTP 429 by itself is ambiguous. Rate-limit rejections retry only while within the attempt budget; the eighth attempt and the one operator-authorized ninth attempt become terminal. Auth and validation rejections are terminal, while network/timeouts, server errors, malformed/lost responses, unexpected multi-status responses, and a lost Supabase completion response require reconciliation.

The migration backfills existing synced rows to `crm_sync_state = 'synced'` and existing `zoho_response_unconfirmed` failures to `reconciliation_required`. The historical `crm_attempt_count` is never reset. An authorized operator may grant one retry per enquiry at any attempt count; if granted at the normal eight-attempt limit, it permits exactly one additional attempt. The retry count and each manual resolution are recorded in the private reconciliation audit table. A second authorization is rejected, preventing a manual retry loop. The migration does not delete records, mark uncertain records synced, or synchronize them automatically. Expired-lease recovery is scoped to the explicit allowlisted enquiry IDs passed to the worker.

The retry timestamp and attempt limit are enforced by the RPC, but retry execution still requires another authorized invocation once the timestamp is due. There is intentionally no Cron or automatic batch trigger in this demo setup.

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

Do not invoke the function before reviewing and applying `supabase/migrations/20261211010000_zoho_crm_sync.sql` in an isolated development project. The migration has not been executed. It removes direct service-role UPDATE grants and exposes only narrow claim/start/complete/fail RPCs to `service_role`; each is `SECURITY DEFINER`, owned by `postgres`, has a fixed search path, and is not executable by `anon` or `authenticated`. The reconciliation RPC is additionally not executable by `service_role`; it is for a privileged database operator only.

## Local checks and limitations

`npm test` includes synthetic tests for standard-field mapping, missing optional email, repeated enquiries, metadata/mandatory checks, selected-ID safeguards, dry-run behavior, validation/auth failures, durable create-start gating, ambiguous outcomes and concurrent worker claims. `supabase/tests/customer_enquiries_security.sql` adds rollback-only lifecycle and manual-confirmation checks for an isolated database. Tests do not contact Zoho or Supabase. The account's actual fields, layout, mandatory fields and picklists cannot be confirmed until an authorized staging request reads its metadata. Do not execute migrations, deploy the function, create a schedule, or process production records as part of this review.
