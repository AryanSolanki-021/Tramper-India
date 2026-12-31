import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  createCustomerEnquiryHandler,
  DuplicateIdempotencyKeyError,
  getTrustedClientIpAddress,
  parseAllowedOrigins,
  type EnquiryRecord,
  type EnquiryStore,
  type BatchSelection,
  type PackageIdentity,
  type StoredEnquiry,
  type VerifiedPackage,
} from '../_shared/customerEnquiry.ts'

const DATABASE_TIMEOUT_MS = 5_000
const TURNSTILE_TIMEOUT_MS = 4_000
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const AUTOMATIC_ZOHO_FUNCTION = 'sync-new-customer-enquiries-to-zoho'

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
      .select('id, slug, name, departure_type, price, price_basis, destination:destinations!packages_destination_id_fkey!inner(is_published)')
      .eq('id', identity.id)
      .eq('slug', identity.slug)
      .eq('status', 'published')
      .eq('destination.is_published', true)
      .maybeSingle()
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Package verification is unavailable.')
    return data ? {
      id: data.id,
      slug: data.slug,
      name: data.name,
      departureType: data.departure_type,
      price: data.price === null ? null : Number(data.price),
      priceBasis: data.price_basis,
    } : null
  }

  async findUpcomingBatch(identity: PackageIdentity, batchId: string, today: string) {
    const { data, error } = await this.client
      .from('package_batches')
      .select('id, departure_date, return_date, price_override, package:packages!inner(name, price, price_basis, departure_type, status, destination:destinations!packages_destination_id_fkey!inner(is_published))')
      .eq('id', batchId)
      .eq('package_id', identity.id)
      .eq('package.slug', identity.slug)
      .eq('package.status', 'published')
      .eq('package.departure_type', 'fixed')
      .eq('package.destination.is_published', true)
      .gte('departure_date', today)
      .maybeSingle()
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Departure verification is unavailable.')
    if (!data) return null
    const packageRow = Array.isArray(data.package) ? data.package[0] : data.package
    if (!packageRow) return null
    const override = data.price_override === null ? null : Number(data.price_override)
    const basePrice = packageRow.price === null ? null : Number(packageRow.price)
    return {
      id: data.id,
      departureDate: data.departure_date,
      returnDate: data.return_date,
      effectivePrice: override ?? basePrice,
      priceBasis: packageRow.price_basis,
      packageName: packageRow.name,
    }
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

  async insertEnquiryWithBatch(record: EnquiryRecord, selection: BatchSelection | null, identity: PackageIdentity | null) {
    if (!record.package_id) return this.insertEnquiry(record)
    const { data, error } = await this.client.rpc('insert_customer_enquiry_with_departure', {
      p_record: record,
      p_package_slug: identity?.slug || null,
      p_batch_id: selection?.id || null,
      p_expected_departure_date: selection?.departureDate || null,
      p_expected_return_date: selection?.returnDate || null,
      p_expected_effective_price: selection?.effectivePrice ?? null,
      p_expected_price_basis: selection?.priceBasis || null,
      p_expected_package_name: selection?.packageName || null,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error?.code === '23505') throw new DuplicateIdempotencyKeyError()
    if (error || !data || typeof data !== 'object') throw new Error('Enquiry storage is unavailable.')
    if (data.state === 'stored' && typeof data.id === 'string') return { id: data.id }
    if (data.state === 'batch_changed' && data.batch) return { batchChanged: data.batch }
    if (data.state === 'batch_unavailable') return { batchUnavailable: true }
    throw new Error('Enquiry storage returned an invalid result.')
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

function queueAutomaticZohoSync(enquiryId: string) {
  const invocationSecret = Deno.env.get('ZOHO_AUTO_SYNC_INVOCATION_SECRET')?.trim()
  if (!supabaseUrl || !invocationSecret) return

  const headers = new Headers({
    Authorization: `Bearer ${invocationSecret}`,
    'Content-Type': 'application/json',
  })
  const publicApiKey = Deno.env.get('SUPABASE_ANON_KEY')?.trim()
  if (publicApiKey) headers.set('apikey', publicApiKey)

  try {
    EdgeRuntime.waitUntil(
      fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/${AUTOMATIC_ZOHO_FUNCTION}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode: 'trigger', enquiryId }),
      }).then((response) => {
        if (!response.ok) console.error('Automatic Zoho sync trigger returned an unsuccessful status.')
      }).catch(() => {
        console.error('Automatic Zoho sync trigger could not reach the worker.')
      }),
    )
  } catch {
    console.error('Automatic Zoho sync trigger could not be scheduled.')
  }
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
  onEnquiryStored: queueAutomaticZohoSync,
})

Deno.serve(handler)
