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
- `ZOHO_LEAD_SOURCE_VALUE` — exact API picklist value in that layout for the website source (for example `Website` only if the account metadata confirms that exact value).
- `ZOHO_SYNC_ALLOWED_ENQUIRY_IDS` — comma-separated UUIDs of synthetic test enquiries only. Explicit `dry_run` and `sync` requests are denied unless every ID is in this list.

Optional:

- `ZOHO_LEAD_STATUS_VALUE` — exact supported Leads picklist value. If omitted, the worker uses `Not Contacted` only when the selected layout supports it; otherwise Zoho's default is used unless the field is mandatory.
- `ZOHO_ENQUIRY_EXTERNAL_ID_FIELD_API_NAME` — custom unique Leads field API name; defaults to `Supabase_Enquiry_ID`.
- `ZOHO_SYNC_ALLOW_BATCH` — defaults to disabled. Set to `true` only after a separately reviewed rollout.
- `ZOHO_SYNC_CREATED_AFTER` — required ISO timestamp cutoff when batch mode is enabled. Batch claims cannot include older enquiries.

The function is configured with `verify_jwt = false` because scheduler-to-function requests use the separate invocation secret rather than a user JWT. It has no CORS headers and rejects requests without that secret. Keep this secret private; do not invoke the function from the browser. The service-role key and all Zoho secrets remain server-side.

## Demo account preparation

Before any `sync` request:

1. Use only a development Supabase project and a personal Zoho demo account with fictional customer data.
2. Create a Leads custom field with API name `Supabase_Enquiry_ID`, type suitable for storing the Supabase UUID, and enable its unique constraint. Set `ZOHO_ENQUIRY_EXTERNAL_ID_FIELD_API_NAME` if the account gives it a different API name.
3. Ensure the chosen active layout includes that unique field and the standard `Last_Name`, `Mobile`, `Description`, and `Lead_Source` fields.
4. Inspect the selected layout's required fields and `Lead_Source` / `Lead_Status` picklists in Zoho. Set the exact layout ID and valid website source option. The worker checks layout metadata before claiming enquiries, fails closed if mandatory fields cannot be mapped, and sets `Company = Individual Traveller` only when the layout requires Company.
5. Ensure the refresh token has permissions for Leads upsert and layout metadata read (Zoho scopes equivalent to `ZohoCRM.modules.leads.ALL` and `ZohoCRM.settings.layouts.READ`). No access token is stored.
6. Put only synthetic enquiry UUIDs in `ZOHO_SYNC_ALLOWED_ENQUIRY_IDS`. Run `dry_run` first. It reads selected pending rows and validates mapping without creating a Zoho Lead or changing CRM state.

Zoho v8 `POST /crm/v8/Leads/upsert` receives `duplicate_check_fields` containing the verified unique enquiry-ID field. This is the recovery mechanism if Zoho creates a Lead but the worker times out before Supabase records its Lead ID: a retry uses the same enquiry UUID and Zoho upsert updates/reports the existing record instead of inserting a second one. The field's uniqueness must be verified in the target account; local leases alone cannot provide this guarantee. Retried upserts can update the mapped fields on an existing Lead, so operators should treat the Supabase enquiry as authoritative for those fields.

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

Both selected modes support at most five IDs per call. `dry_run` returns readiness and API field names, never customer values. `sync` claims pending rows and creates/updates Leads. `batch` accepts an optional limit from 1 to 5 and is rejected unless batch mode and a creation-time cutoff have both been explicitly configured:

```json
{ "mode": "batch", "limit": 5 }
```

Do not enable batch mode for the demo. For later production scheduling, use a secured server-side scheduler (such as Supabase Cron calling the function with the invocation secret). The deployment config and worker are prepared for this, but no schedule is created or activated.

## Mapping and retry behavior

- `full_name` → `First_Name` + `Last_Name` when multiple words; a single-word name is preserved as `Last_Name` and in `Description`.
- `mobile_number` → `Mobile`; optional `email` → `Email`.
- Package, expected date, traveller count, message, original full name, source attribution and enquiry UUID → `Description`.
- All approved website enquiry channels map to the account-validated website value in `Lead_Source`; the original internal source label is retained in `Description`.
- `Lead_Status` uses the requested/default value only if the selected layout's actual picklist supports it.
- `Company` is set to `Individual Traveller` only if the live layout marks Company mandatory.

The additive migration adds a 5-minute lease, fencing token, retry time and attempt timestamp. `FOR UPDATE SKIP LOCKED` claims prevent concurrent workers from claiming one enquiry; completion/failure RPCs require the current unexpired fencing token. Transient errors use jittered exponential backoff, capped below 24 hours, and stop after eight attempts. If the eighth attempt crashes without recording an outcome, the next eligible claim marks it `failed` with `zoho_response_unconfirmed` for manual reconciliation. Permanent mapping/API validation failures are marked `failed` and are not automatically retried. Stored error values are fixed sanitized codes only. No enquiry is deleted.

Do not invoke the function before reviewing and applying `supabase/migrations/20261211010000_zoho_crm_sync.sql` in the isolated development project. The migration has not been executed. It removes direct service-role UPDATE grants for CRM columns and exposes only the narrow claim/complete/fail RPCs to `service_role`; the RPCs are `SECURITY DEFINER`, owned by `postgres`, have a fixed search path, and are not executable by `anon` or `authenticated`.

## Local checks and limitations

`npm test` includes synthetic tests for mapping, layout requirements, selected-ID safeguards, dry-run behavior, retry scheduling and sync completion. Those tests do not contact Zoho or Supabase. Run a dry run in the isolated demo project before any synthetic `sync` request. Do not execute migrations, deploy the function, create a schedule, or process production records as part of this review.
