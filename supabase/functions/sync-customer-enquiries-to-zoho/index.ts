import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  createZohoSyncHandler,
  ZohoSyncError,
  type ZohoEnquiry,
  type ZohoLeadLayout,
  type ZohoSyncConfig,
  type ZohoSyncStore,
} from '../_shared/zohoSync.ts'

const DATABASE_TIMEOUT_MS = 8_000
const ZOHO_TIMEOUT_MS = 10_000
const ZOHO_OAUTH_URL = 'https://accounts.zoho.in/oauth/v2/token'
const APPROVED_ZOHO_API_DOMAIN = 'https://www.zohoapis.in'

type RuntimeConfig = ZohoSyncConfig & {
  supabaseUrl: string
  serviceRoleKey: string
  zohoClientId: string
  zohoClientSecret: string
  zohoRefreshToken: string
  zohoApiDomain: string
}

function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim()
  if (!value) throw new Error('missing_configuration')
  return value
}

function readRuntimeConfig(): RuntimeConfig {
  const apiDomain = requiredEnv('ZOHO_API_DOMAIN').replace(/\/+$/, '')
  if (apiDomain !== APPROVED_ZOHO_API_DOMAIN) throw new Error('invalid_configuration')

  const invocationSecret = requiredEnv('ZOHO_SYNC_INVOCATION_SECRET')
  if (invocationSecret.length < 32) throw new Error('invalid_configuration')

  const rawIds = Deno.env.get('ZOHO_SYNC_ALLOWED_ENQUIRY_IDS')?.trim() ?? ''
  const allowedEnquiryIds = new Set(
    rawIds ? rawIds.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean) : [],
  )
  if ([...allowedEnquiryIds].some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    throw new Error('invalid_configuration')
  }

  const allowBatch = Deno.env.get('ZOHO_SYNC_ALLOW_BATCH') === 'true'
  const configuredCutoff = Deno.env.get('ZOHO_SYNC_CREATED_AFTER')?.trim() ?? ''
  const createdAfter = configuredCutoff && !Number.isNaN(Date.parse(configuredCutoff))
    ? new Date(configuredCutoff).toISOString()
    : null
  if (allowBatch && !createdAfter) throw new Error('invalid_configuration')

  return {
    invocationSecret,
    allowedEnquiryIds,
    allowBatch,
    createdAfter,
    leadsLayoutId: requiredEnv('ZOHO_LEADS_LAYOUT_ID'),
    leadSourceValue: requiredEnv('ZOHO_LEAD_SOURCE_VALUE'),
    leadStatusValue: Deno.env.get('ZOHO_LEAD_STATUS_VALUE')?.trim() || null,
    externalIdField: Deno.env.get('ZOHO_ENQUIRY_EXTERNAL_ID_FIELD_API_NAME')?.trim() || 'Supabase_Enquiry_ID',
    supabaseUrl: requiredEnv('SUPABASE_URL'),
    serviceRoleKey: requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
    zohoClientId: requiredEnv('ZOHO_CLIENT_ID'),
    zohoClientSecret: requiredEnv('ZOHO_CLIENT_SECRET'),
    zohoRefreshToken: requiredEnv('ZOHO_REFRESH_TOKEN'),
    zohoApiDomain: apiDomain,
  }
}

class SupabaseZohoSyncStore implements ZohoSyncStore {
  constructor(private readonly client: SupabaseClient) {}

  async getPendingEnquiries(ids: string[]) {
    const { data, error } = await this.client
      .from('customer_enquiries')
      .select('id, full_name, mobile_number, email, interested_package, expected_travel_date, number_of_travellers, message, enquiry_source, created_at, crm_attempt_count')
      .in('id', ids)
      .eq('crm_status', 'pending')
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry lookup failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async claimPending(input: {
    claimToken: string
    enquiryIds: string[] | null
    createdAfter: string | null
    limit: number
  }) {
    const { data, error } = await this.client.rpc('claim_customer_enquiries_for_zoho', {
      p_claim_token: input.claimToken,
      p_enquiry_ids: input.enquiryIds,
      p_created_after: input.createdAfter,
      p_limit: input.limit,
      p_lease_seconds: 300,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry claim failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async markSynced(input: { enquiryId: string; claimToken: string; zohoLeadId: string }) {
    const { data, error } = await this.client.rpc('complete_customer_enquiry_zoho', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
      p_zoho_lead_id: input.zohoLeadId,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry completion failed.')
    return data === true
  }

  async markFailed(input: {
    enquiryId: string
    claimToken: string
    errorCode: Parameters<ZohoSyncStore['markFailed']>[0]['errorCode']
    permanent: boolean
    nextAttemptAt: string | null
  }) {
    const { data, error } = await this.client.rpc('fail_customer_enquiry_zoho', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
      p_error_code: input.errorCode,
      p_permanent: input.permanent,
      p_next_attempt_at: input.nextAttemptAt,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry failure update failed.')
    return data === true
  }
}

function parseZohoErrorCode(payload: unknown) {
  if (!payload || typeof payload !== 'object') return ''
  const value = payload as Record<string, unknown>
  const first = Array.isArray(value.data) ? value.data[0] : null
  return first && typeof first === 'object' && typeof (first as Record<string, unknown>).code === 'string'
    ? (first as Record<string, string>).code
    : typeof value.code === 'string' ? value.code : ''
}

function errorForHttpStatus(status: number): ZohoSyncError {
  if (status === 401 || status === 403) return new ZohoSyncError('zoho_auth_failed', true)
  if (status === 429) return new ZohoSyncError('zoho_rate_limited', false)
  if (status >= 500 || status === 408) return new ZohoSyncError('zoho_server_error', false)
  return new ZohoSyncError('zoho_invalid_lead_data', true)
}

function createZohoClient(config: RuntimeConfig) {
  const apiRoot = config.zohoApiDomain
  if (apiRoot !== APPROVED_ZOHO_API_DOMAIN) throw new Error('invalid_configuration')

  return {
    async refreshAccessToken() {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: config.zohoClientId,
        client_secret: config.zohoClientSecret,
        refresh_token: config.zohoRefreshToken,
      })
      let response: Response
      try {
        response = await fetch(ZOHO_OAUTH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
        })
      } catch {
        throw new ZohoSyncError('zoho_network_error', false)
      }
      let payload: Record<string, unknown>
      try {
        payload = await response.json() as Record<string, unknown>
      } catch {
        throw new ZohoSyncError('zoho_auth_failed', true)
      }
      if (!response.ok || typeof payload.access_token !== 'string') {
        throw errorForHttpStatus(response.status)
      }
      if (typeof payload.api_domain === 'string') {
        try {
          if (new URL(payload.api_domain).origin !== apiRoot) {
            throw new ZohoSyncError('zoho_auth_failed', true)
          }
        } catch {
          throw new ZohoSyncError('zoho_auth_failed', true)
        }
      }
      return payload.access_token
    },

    async getLeadLayouts(accessToken: string) {
      let response: Response
      try {
        response = await fetch(`${apiRoot}/crm/v8/settings/layouts?module=Leads`, {
          headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
          signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
        })
      } catch {
        throw new ZohoSyncError('zoho_network_error', false)
      }
      let payload: Record<string, unknown>
      try {
        payload = await response.json() as Record<string, unknown>
      } catch {
        throw new ZohoSyncError('zoho_layout_configuration', true)
      }
      if (!response.ok) throw errorForHttpStatus(response.status)
      if (!Array.isArray(payload.data)) throw new ZohoSyncError('zoho_layout_configuration', true)
      return payload.data as ZohoLeadLayout[]
    },

    async upsertLead(
      accessToken: string,
      _layoutId: string,
      externalIdField: string,
      lead: Record<string, unknown>,
    ) {
      let response: Response
      try {
        response = await fetch(`${apiRoot}/crm/v8/Leads/upsert`, {
          method: 'POST',
          headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            data: [lead],
            duplicate_check_fields: [externalIdField],
            trigger: [],
          }),
          signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
        })
      } catch {
        throw new ZohoSyncError('zoho_network_error', false)
      }
      let payload: Record<string, unknown>
      try {
        payload = await response.json() as Record<string, unknown>
      } catch {
        throw new ZohoSyncError('zoho_response_unconfirmed', false)
      }
      if (!response.ok) throw errorForHttpStatus(response.status)
      const first = Array.isArray(payload.data) ? payload.data[0] as Record<string, unknown> | undefined : undefined
      const details = first?.details && typeof first.details === 'object'
        ? first.details as Record<string, unknown>
        : null
      if (first?.status !== 'success') {
        const code = parseZohoErrorCode(payload)
        if (code === 'INTERNAL_ERROR' || code === 'TOO_MANY_REQUESTS') {
          throw new ZohoSyncError(code === 'TOO_MANY_REQUESTS' ? 'zoho_rate_limited' : 'zoho_server_error', false)
        }
        throw new ZohoSyncError('zoho_invalid_lead_data', true)
      }
      const id = details?.id ?? first?.id
      if (typeof id !== 'string' && typeof id !== 'number') {
        throw new ZohoSyncError('zoho_response_unconfirmed', false)
      }
      return String(id)
    },
  }
}

let handler: (request: Request) => Promise<Response>
try {
  const config = readRuntimeConfig()
  const client = createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  handler = createZohoSyncHandler({
    config,
    store: new SupabaseZohoSyncStore(client),
    zoho: createZohoClient(config),
  })
} catch {
  handler = async (request: Request) => {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }
    return new Response(JSON.stringify({ error: 'sync_configuration_unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }
}

Deno.serve(handler)
