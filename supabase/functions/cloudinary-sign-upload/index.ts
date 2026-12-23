import {
  authorizeAdmin,
  cloudinaryConfig,
  cloudinarySignature,
  CORS_HEADERS,
  isJsonObject,
  jsonResponse,
  SupabaseEnvironmentError,
} from '../_shared/heroMedia.ts'

// Required Supabase env vars: SUPABASE_URL and SUPABASE_ANON_KEY or SUPABASE_PUBLISHABLE_KEY.
const UPLOAD_PRESET_SECRET = 'CLOUDINARY_PACKAGE_IMAGE_UPLOAD_PRESET'
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'A valid JSON request body is required.' }, 400)
  }
  if (!isJsonObject(body)) return jsonResponse({ error: 'A JSON object is required.' }, 400)

  let access
  try {
    access = await authorizeAdmin(request)
  } catch (error) {
    console.error('Unable to verify package image administrator access.', error)
    if (error instanceof SupabaseEnvironmentError) {
      return jsonResponse({ error: 'Supabase Auth environment is not configured.' }, 503)
    }
    return jsonResponse({ error: 'Unable to verify administrator access.' }, 503)
  }
  if (!access) return jsonResponse({ error: 'Administrator authentication is required.' }, 401)
  if (!access.isAdmin) return jsonResponse({ error: 'Administrator access is required.' }, 403)

  if (typeof body.file_type !== 'string' || !ACCEPTED_IMAGE_TYPES.has(body.file_type)) {
    return jsonResponse({ error: 'Unsupported image. Choose a JPG, PNG or WebP file.' }, 415)
  }
  if (typeof body.file_size !== 'number' || !Number.isInteger(body.file_size)
    || body.file_size <= 0 || body.file_size > MAX_IMAGE_BYTES) {
    return jsonResponse({ error: 'Image must be no larger than 5 MB.' }, 413)
  }

  let config
  try {
    config = cloudinaryConfig()
  } catch (error) {
    console.error('Cloudinary package image configuration is unavailable.', error)
    return jsonResponse({ error: 'Package image upload is not configured.' }, 503)
  }

  const uploadPreset = Deno.env.get(UPLOAD_PRESET_SECRET)
  if (!uploadPreset || !/^[A-Za-z0-9_-]+$/.test(uploadPreset)) {
    return jsonResponse({ error: 'The signed package image upload preset is not configured.' }, 503)
  }

  const timestamp = Math.floor(Date.now() / 1000).toString()
  const parameters = { timestamp, upload_preset: uploadPreset }
  try {
    const signature = await cloudinarySignature(parameters, config.apiSecret)
    return jsonResponse({
      cloud_name: config.cloudName,
      api_key: config.apiKey,
      ...parameters,
      signature,
    })
  } catch (error) {
    console.error('Unable to sign the package image upload.', error)
    return jsonResponse({ error: 'Unable to sign the package image upload.' }, 503)
  }
})
