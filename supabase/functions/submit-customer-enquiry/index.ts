import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  createCustomerEnquiryHandler,
  DuplicateIdempotencyKeyError,
  getTrustedClientIpAddress,
  parseAllowedOrigins,
  type EnquiryRecord,
  type EnquiryStore,
  type PackageIdentity,
  type StoredEnquiry,
  type VerifiedPackage,
} from '../_shared/customerEnquiry.ts'

const DATABASE_TIMEOUT_MS = 5_000
const TURNSTILE_TIMEOUT_MS = 4_000
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

async function hmacSha256(secret: string, value: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function verifyTurnstile(token: string, secret: string, hostname: string) {
  const body = new URLSearchParams({ secret, response: token })
  const response = await fetch(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error('Turnstile verification endpoint is unavailable.')

  const result = await response.json()
  return result.success === true
    && result.hostname === hostname
    && result.action === 'customer_enquiry'
}

class SupabaseEnquiryStore implements EnquiryStore {
  constructor(private readonly client: SupabaseClient) {}

  async consumeRateLimit(ipHash: string) {
    const { data, error } = await this.client
      .rpc('consume_customer_enquiry_rate_limit', { p_ip_hash: ipHash })
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Rate-limit storage is unavailable.')
    return data === true
  }

  async findByIdempotencyHash(keyHash: string): Promise<StoredEnquiry | null> {
    const { data, error } = await this.client
      .from('customer_enquiries')
      .select('id, request_fingerprint')
      .eq('idempotency_key_hash', keyHash)
      .maybeSingle()
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Idempotency lookup is unavailable.')
    return data ? { id: data.id, requestFingerprint: data.request_fingerprint } : null
  }

  async findPublishedPackage(identity: PackageIdentity): Promise<VerifiedPackage | null> {
    const { data, error } = await this.client
      .from('packages')
      .select('id, slug, name, destination:destinations!inner(is_published)')
      .eq('id', identity.id)
      .eq('slug', identity.slug)
      .eq('status', 'published')
      .eq('destination.is_published', true)
      .maybeSingle()
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Package verification is unavailable.')
    return data ? { id: data.id, slug: data.slug, name: data.name } : null
  }

  async insertEnquiry(record: EnquiryRecord) {
    const { data, error } = await this.client
      .from('customer_enquiries')
      .insert(record)
      .select('id')
      .single()
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error?.code === '23505') throw new DuplicateIdempotencyKeyError()
    if (error || !data?.id) throw new Error('Enquiry storage is unavailable.')
    return { id: data.id }
  }
}

const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
let allowedOrigins = new Set<string>()
try {
  allowedOrigins = parseAllowedOrigins(Deno.env.get('ENQUIRY_ALLOWED_ORIGINS'))
} catch {
  allowedOrigins = new Set()
}

let serviceClient: SupabaseClient | null = null
function createStore() {
  if (!supabaseUrl || !serviceRoleKey) throw new Error('Server-side Supabase configuration is missing.')
  if (!serviceClient) {
    serviceClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  }
  return new SupabaseEnquiryStore(serviceClient)
}

const handler = createCustomerEnquiryHandler({
  config: {
    allowedOrigins,
    rateLimitHmacSecret: Deno.env.get('RATE_LIMIT_HMAC_SECRET') || '',
    idempotencyHmacSecret: Deno.env.get('IDEMPOTENCY_HMAC_SECRET') || '',
    turnstileSecretKey: Deno.env.get('TURNSTILE_SECRET_KEY') || '',
    businessTimeZone: Deno.env.get('ENQUIRY_BUSINESS_TIME_ZONE') || 'Asia/Kolkata',
  },
  createStore,
  getClientIp: getTrustedClientIpAddress,
  hmac: hmacSha256,
  verifyTurnstile,
})

Deno.serve(handler)
