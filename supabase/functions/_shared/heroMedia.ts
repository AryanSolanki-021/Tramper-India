import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  })
}

export function cloudinaryConfig() {
  const cloudName = Deno.env.get('CLOUDINARY_CLOUD_NAME')
  const apiKey = Deno.env.get('CLOUDINARY_API_KEY')
  const apiSecret = Deno.env.get('CLOUDINARY_API_SECRET')
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error('Cloudinary hero-media secrets are not configured.')
  }
  return { cloudName, apiKey, apiSecret }
}

export class SupabaseEnvironmentError extends Error {}

export class RateLimitServiceError extends Error {}

export type RateLimitOperation = 'sign' | 'verify' | 'delete'

export async function authorizeAdmin(request: Request) {
  const authorization = request.headers.get('Authorization')
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const supabaseKey = Deno.env.get('SUPABASE_ANON_KEY') || Deno.env.get('SUPABASE_PUBLISHABLE_KEY')
  if (!supabaseUrl || !supabaseKey) {
    throw new SupabaseEnvironmentError('SUPABASE_URL and SUPABASE_ANON_KEY or SUPABASE_PUBLISHABLE_KEY must be configured.')
  }
  if (!token) return null

  const client = createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: { user }, error: authError } = await client.auth.getUser(token)
  if (authError || !user) return null

  const { data: membership, error: membershipError } = await client
    .from('admin_users')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle()
  if (membershipError) throw new Error(`Unable to verify administrator membership: ${membershipError.message}`)
  if (!membership) return { client, user, isAdmin: false }

  return { client, user, isAdmin: true }
}

export async function consumeRateLimit(client: ReturnType<typeof createClient>, operation: RateLimitOperation) {
  const { data: allowed, error: rateError } = await client.rpc('consume_hero_video_upload_rate_limit', {
    p_operation: operation,
  })
  if (rateError) {
    console.error(`Unable to apply hero video ${operation} rate limit.`, rateError)
    throw new RateLimitServiceError(`Unable to enforce the hero video ${operation} rate limit.`)
  }
  return allowed === true
}

function toHex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function cloudinarySignature(parameters: Record<string, string>, apiSecret: string) {
  const canonical = Object.entries(parameters)
    .filter(([, value]) => value !== '')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
  const input = new TextEncoder().encode(`${canonical}${apiSecret}`)
  return toHex(await crypto.subtle.digest('SHA-1', input))
}

export type CloudinaryFolderMode = 'dynamic' | 'fixed'

export async function getCloudinaryFolderMode(config = cloudinaryConfig()): Promise<CloudinaryFolderMode> {
  const endpoint = new URL(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/config`)
  endpoint.searchParams.set('settings', 'true')
  const response = await fetch(endpoint, {
    headers: { Authorization: `Basic ${btoa(`${config.apiKey}:${config.apiSecret}`)}` },
  })
  if (!response.ok) {
    throw new Error(`Cloudinary folder mode lookup failed with HTTP ${response.status}.`)
  }
  const result = await response.json()
  if (result.cloud_name !== config.cloudName
    || !['dynamic', 'fixed'].includes(result.settings?.folder_mode)) {
    throw new Error('Cloudinary returned an unknown folder mode.')
  }
  return result.settings.folder_mode
}

export function heroPublicIdPattern(mode: CloudinaryFolderMode) {
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  const path = mode === 'dynamic' ? '' : 'tramper\\/hero-media\\/'
  return new RegExp(`^${path}hero-${uuid}$`)
}


export async function getCloudinaryVideo(publicId: string) {
  const config = cloudinaryConfig()

  // Use the existing helper to determine folder mode.
  const folderMode = await getCloudinaryFolderMode(config)

  const encodedPublicId = publicId
    .split('/')
    .map(encodeURIComponent)
    .join('/')

  const endpoint = new URL(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}` +
    `/resources/video/upload/${encodedPublicId}`
  )

  // Request extended video metadata.
  endpoint.searchParams.set('media_metadata', 'true')

  const response = await fetch(endpoint, {
    headers: {
      Authorization:
        `Basic ${btoa(`${config.apiKey}:${config.apiSecret}`)}`,
    },
  })

  if (!response.ok) {
    throw new Error(
      `Cloudinary video lookup failed: HTTP ${response.status}`
    )
  }

  const resource = await response.json()

  return { config, folderMode, resource }
}


export async function destroyCloudinaryVideo(publicId: string, apiKey: string, apiSecret: string, cloudName: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = await cloudinarySignature({ public_id: publicId, timestamp }, apiSecret)
  const body = new URLSearchParams({
    api_key: apiKey,
    public_id: publicId,
    timestamp,
    signature,
  })
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/video/destroy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  const result = await response.json()
  if (!response.ok || result.result !== 'ok') {
    throw new Error(`Cloudinary did not confirm video deletion (HTTP ${response.status}).`)
  }
}
