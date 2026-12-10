import {
  authorizeAdmin,
  cloudinaryConfig,
  cloudinarySignature,
  CORS_HEADERS,
  consumeRateLimit,
  getCloudinaryVideo,
  getCloudinaryFolderMode,
  heroPublicIdPattern,
  isJsonObject,
  jsonResponse,
  RateLimitServiceError,
  SupabaseEnvironmentError,
} from '../_shared/heroMedia.ts'

const HERO_FOLDER = 'tramper/hero-media'
const MAX_VIDEO_BYTES = 100 * 1024 * 1024
const MAX_VIDEO_DURATION = 30
const UPLOAD_PRESET_SECRET = 'CLOUDINARY_HERO_VIDEO_UPLOAD_PRESET'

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
  const action = body.action
  if (action !== 'sign' && action !== 'verify') {
    return jsonResponse({ error: 'Unsupported video action.' }, 400)
  }

  let access
  try {
    access = await authorizeAdmin(request)
  } catch (error) {
    console.error('Unable to verify hero video administrator access.', error)
    if (error instanceof SupabaseEnvironmentError) {
      return jsonResponse({ error: 'Supabase Auth environment is not configured.' }, 503)
    }
    return jsonResponse({ error: 'Unable to verify administrator access.' }, 503)
  }
  if (!access) return jsonResponse({ error: 'Administrator authentication is required.' }, 401)
  if (!access.isAdmin) return jsonResponse({ error: 'Administrator access is required.' }, 403)

  try {
    const allowed = await consumeRateLimit(access.client, action)
    if (!allowed) return jsonResponse({ error: 'Hero video request limit reached. Try again later.' }, 429)
  } catch (error) {
    if (error instanceof RateLimitServiceError) {
      return jsonResponse({ error: error.message }, 503)
    }
    console.error('Unable to enforce the hero video request limit.', error)
    return jsonResponse({ error: 'Unable to enforce the hero video request limit.' }, 503)
  }

  let config
  try {
    config = cloudinaryConfig()
  } catch (error) {
    console.error(error)
    return jsonResponse({ error: 'Hero video upload is not configured.' }, 503)
  }

  if (action === 'sign') {
    const uploadPreset = Deno.env.get(UPLOAD_PRESET_SECRET)
    if (!uploadPreset || !/^[A-Za-z0-9_-]+$/.test(uploadPreset)) {
      return jsonResponse({ error: 'The dedicated hero video upload preset is not configured.' }, 503)
    }

    let folderMode
    try {
      folderMode = await getCloudinaryFolderMode(config)
    } catch (error) {
      console.error('Unable to determine Cloudinary folder mode.', error)
      return jsonResponse({ error: 'Cloudinary folder mode could not be verified.' }, 503)
    }

    const assetName = `hero-${crypto.randomUUID()}`
    const publicId = folderMode === 'dynamic' ? assetName : `${HERO_FOLDER}/${assetName}`
    const uploadParameters = {
      ...(folderMode === 'dynamic' ? { asset_folder: HERO_FOLDER } : {}),
      overwrite: 'false',
      public_id: publicId,
      timestamp: Math.floor(Date.now() / 1000).toString(),
      upload_preset: uploadPreset,
    }
    const signature = await cloudinarySignature(uploadParameters, config.apiSecret)
    return jsonResponse({
      cloud_name: config.cloudName,
      api_key: config.apiKey,
      upload_parameters: uploadParameters,
      signature,
      expected_public_id: publicId,
    })
  }

  const publicId = String(body.public_id || '')
  if (!/^hero-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(publicId)
    && !/^tramper\/hero-media\/hero-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(publicId)) {
    return jsonResponse({ error: 'Invalid hero video reference.' }, 400)
  }
  let cloudinaryResult
  try {
    cloudinaryResult = await getCloudinaryVideo(publicId)
  } catch (error) {
    console.error('Unable to verify the uploaded Cloudinary hero video.', error)
    return jsonResponse({ error: 'Cloudinary could not verify the uploaded video.' }, 502)
  }
  const { config: videoConfig, folderMode, resource } = cloudinaryResult
  if (!heroPublicIdPattern(folderMode).test(publicId)) {
    return jsonResponse({ error: 'Invalid hero video reference.' }, 400)
  }
  if (!resource || resource.resource_type !== 'video' || resource.public_id !== publicId
    || (folderMode === 'dynamic' && resource.asset_folder !== HERO_FOLDER)) {
    return jsonResponse({ error: 'The uploaded asset is not in the approved hero-media folder.' }, 422)
  }


console.log('Hero video metadata:', {
  format: resource.format,
  bytes: resource.bytes,
  duration: resource.duration,
  width: resource.width,
  height: resource.height,
  hasSecureUrl: typeof resource.secure_url === 'string',
  hasVideoMetadata: !!resource.video_metadata,
})

  const valid = resource.format === 'mp4'
    && Number.isFinite(resource.bytes) && resource.bytes > 0 && resource.bytes <= MAX_VIDEO_BYTES
    && Number.isFinite(resource.duration) && resource.duration > 0 && resource.duration <= MAX_VIDEO_DURATION
    && Number.isInteger(resource.width) && resource.width >= 640 && resource.width <= 1920
    && Number.isInteger(resource.height) && resource.height >= 360 && resource.height <= 1080
    && typeof resource.secure_url === 'string'
    && resource.secure_url.startsWith(`https://res.cloudinary.com/${videoConfig.cloudName}/video/upload/`)
  if (!valid) {
    return jsonResponse({ error: 'Video failed server-side format, size, duration, or resolution checks.' }, 422)
  }

  return jsonResponse({
    public_id: resource.public_id,
    secure_url: resource.secure_url,
    bytes: resource.bytes,
    duration: resource.duration,
    width: resource.width,
    height: resource.height,
  })
})
