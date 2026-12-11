import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { createZohoClient } from '../_shared/zohoClient.ts'
import {
  createZohoSyncHandler,
  type ZohoEnquiry,
  type ZohoSyncConfig,
  type ZohoSyncStore,
} from '../_shared/zohoSync.ts'

const DATABASE_TIMEOUT_MS = 8_000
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

  if (Deno.env.get('ZOHO_SYNC_ALLOW_BATCH') === 'true') throw new Error('invalid_configuration')

  return {
    invocationSecret,
    allowedEnquiryIds,
    leadsLayoutId: requiredEnv('ZOHO_LEADS_LAYOUT_ID'),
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
      .eq('crm_sync_state', 'not_started')
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry lookup failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async claimPending(input: {
    claimToken: string
    enquiryIds: string[]
    limit: number
  }) {
    const { data, error } = await this.client.rpc('claim_customer_enquiries_for_zoho', {
      p_claim_token: input.claimToken,
      p_enquiry_ids: input.enquiryIds,
      p_created_after: null,
      p_limit: input.limit,
      p_lease_seconds: 300,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry claim failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async markCreationStarted(input: { enquiryId: string; claimToken: string }) {
    const { data, error } = await this.client.rpc('start_customer_enquiry_zoho_create', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry create start failed.')
    return data === true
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

let handler: (request: Request) => Promise<Response>
try {
  const config = readRuntimeConfig()
  const client = createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  handler = createZohoSyncHandler({
    config,
    store: new SupabaseZohoSyncStore(client),
    zoho: createZohoClient({
      clientId: config.zohoClientId,
      clientSecret: config.zohoClientSecret,
      refreshToken: config.zohoRefreshToken,
      apiDomain: config.zohoApiDomain,
    }),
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
