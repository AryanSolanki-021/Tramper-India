import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { createZohoClient } from '../_shared/zohoClient.ts'
import { SupabaseZohoSyncStore } from '../_shared/supabaseZohoSyncStore.ts'
import {
  createZohoAutomaticSyncHandler,
  type ZohoSyncConfig,
} from '../_shared/zohoSync.ts'

const APPROVED_ZOHO_API_DOMAIN = 'https://www.zohoapis.in'

function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim()
  if (!value) throw new Error('missing_configuration')
  return value
}

function readRuntimeConfig() {
  const apiDomain = requiredEnv('ZOHO_API_DOMAIN').replace(/\/+$/, '')
  if (apiDomain !== APPROVED_ZOHO_API_DOMAIN) throw new Error('invalid_configuration')

  const automaticInvocationSecret = requiredEnv('ZOHO_AUTO_SYNC_INVOCATION_SECRET')
  if (automaticInvocationSecret.length < 32) throw new Error('invalid_configuration')

  const config: ZohoSyncConfig = {
    invocationSecret: automaticInvocationSecret,
    allowedEnquiryIds: new Set(),
    leadsLayoutId: requiredEnv('ZOHO_LEADS_LAYOUT_ID'),
  }

  return {
    automaticInvocationSecret,
    config,
    supabaseUrl: requiredEnv('SUPABASE_URL'),
    serviceRoleKey: requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
    zohoClientId: requiredEnv('ZOHO_CLIENT_ID'),
    zohoClientSecret: requiredEnv('ZOHO_CLIENT_SECRET'),
    zohoRefreshToken: requiredEnv('ZOHO_REFRESH_TOKEN'),
    zohoAccessTokenEncryptionKey: requiredEnv('ZOHO_ACCESS_TOKEN_ENCRYPTION_KEY'),
    zohoApiDomain: apiDomain,
  }
}

let handler: (request: Request) => Promise<Response>
try {
  const config = readRuntimeConfig()
  const client = createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const store = new SupabaseZohoSyncStore(client)
  handler = createZohoAutomaticSyncHandler({
    config: config.config,
    store,
    automaticInvocationSecret: config.automaticInvocationSecret,
    zoho: createZohoClient({
      clientId: config.zohoClientId,
      clientSecret: config.zohoClientSecret,
      refreshToken: config.zohoRefreshToken,
      apiDomain: config.zohoApiDomain,
      tokenCacheStore: store,
      tokenEncryptionKey: config.zohoAccessTokenEncryptionKey,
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
    return new Response(JSON.stringify({ error: 'automatic_sync_configuration_unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }
}

Deno.serve(handler)
