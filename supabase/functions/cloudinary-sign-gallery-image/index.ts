import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  authorizeAdmin,
  cloudinaryConfig,
  cloudinarySignature,
  CORS_HEADERS,
  getCloudinaryFolderMode,
  isJsonObject,
  jsonResponse,
  RateLimitServiceError,
  SupabaseEnvironmentError,
} from '../_shared/heroMedia.ts'
import {
  GALLERY_FOLDER,
  galleryPublicIdPattern,
  lookupCloudinaryImage,
  MAX_GALLERY_IMAGE_BYTES,
  verifyGalleryImageResource,
} from '../_shared/galleryMedia.ts'

const PRESET_SECRET = 'CLOUDINARY_GALLERY_IMAGE_UPLOAD_PRESET'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PUBLIC_ID_PATTERN = /^(gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tramper-india\/gallery\/gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

async function consumeGalleryRateLimit(
  client: SupabaseClient,
  operation: 'sign' | 'verify',
) {
  const { data: allowed, error } = await client.rpc('consume_gallery_image_rate_limit', {
    p_operation: operation,
  })
  if (error) {
    console.error(`Unable to enforce the Gallery image ${operation} limit.`, error)
    throw new RateLimitServiceError(`Unable to enforce the Gallery image ${operation} limit.`)
  }
  return allowed === true
}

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
  if (body.action !== 'sign' && body.action !== 'verify') {
    return jsonResponse({ error: 'Unsupported Gallery image action.' }, 400)
  }
  const action = body.action

  let access
  try {
    access = await authorizeAdmin(request)
  } catch (error) {
    console.error('Unable to verify Gallery image administrator access.', error)
    if (error instanceof SupabaseEnvironmentError) {
      return jsonResponse({ error: 'Supabase Auth environment is not configured.' }, 503)
    }
    return jsonResponse({ error: 'Unable to verify administrator access.' }, 503)
  }
  if (!access) return jsonResponse({ error: 'Administrator authentication is required.' }, 401)
  if (!access.isAdmin) return jsonResponse({ error: 'Administrator access is required.' }, 403)

  try {
    if (!await consumeGalleryRateLimit(access.client, action)) {
      return jsonResponse({ error: 'Gallery image request limit reached. Try again later.' }, 429)
    }
  } catch (error) {
    if (error instanceof RateLimitServiceError) {
      return jsonResponse({ error: error.message }, 503)
    }
    console.error('Unable to enforce the Gallery image request limit.', error)
    return jsonResponse({ error: 'Unable to enforce the Gallery image request limit.' }, 503)
  }

  let config
  try {
    config = cloudinaryConfig()
  } catch (error) {
    console.error('Cloudinary Gallery configuration is unavailable.', error)
    return jsonResponse({ error: 'Gallery image upload is not configured.' }, 503)
  }

  if (action === 'sign') {
    const uploadPreset = Deno.env.get(PRESET_SECRET)
    if (!uploadPreset || !/^[A-Za-z0-9_-]+$/.test(uploadPreset)) {
      return jsonResponse({ error: 'The dedicated Gallery image upload preset is not configured.' }, 503)
    }

    let folderMode
    try {
      folderMode = await getCloudinaryFolderMode(config)
    } catch (error) {
      console.error('Unable to determine Cloudinary folder mode for Gallery uploads.', error)
      return jsonResponse({ error: 'Cloudinary folder mode could not be verified.' }, 503)
    }

    const uploadId = crypto.randomUUID()
    const publicId = folderMode === 'dynamic'
      ? `gallery-${uploadId}`
      : `${GALLERY_FOLDER}/gallery-${uploadId}`
    const parameters = {
      ...(folderMode === 'dynamic' ? { asset_folder: GALLERY_FOLDER } : {}),
      context: `gallery_owner=${access.user.id}|gallery_upload_id=${uploadId}`,
      overwrite: 'false',
      public_id: publicId,
      timestamp: Math.floor(Date.now() / 1000).toString(),
      upload_preset: uploadPreset,
    }

    try {
      const signature = await cloudinarySignature(parameters, config.apiSecret)
      return jsonResponse({
        cloud_name: config.cloudName,
        api_key: config.apiKey,
        upload_parameters: parameters,
        signature,
        expected_public_id: publicId,
        upload_id: uploadId,
        max_file_size: MAX_GALLERY_IMAGE_BYTES,
      })
    } catch (error) {
      console.error('Unable to sign the Gallery image upload.', error)
      return jsonResponse({ error: 'Unable to sign the Gallery image upload.' }, 503)
    }
  }

  const publicId = typeof body.public_id === 'string' ? body.public_id : ''
  const uploadId = typeof body.upload_id === 'string' ? body.upload_id : ''
  const assetId = typeof body.asset_id === 'string' ? body.asset_id : ''
  if (!PUBLIC_ID_PATTERN.test(publicId)
    || !UUID_PATTERN.test(uploadId)
    || !/^[0-9a-f]{32}$/.test(assetId)) {
    return jsonResponse({ error: 'Invalid Gallery image upload reference.' }, 400)
  }

  let folderMode
  try {
    folderMode = await getCloudinaryFolderMode(config)
  } catch (error) {
    console.error('Unable to determine Cloudinary folder mode for Gallery verification.', error)
    return jsonResponse({ error: 'Cloudinary folder mode could not be verified.' }, 503)
  }
  if (!galleryPublicIdPattern(folderMode).test(publicId)) {
    return jsonResponse({ error: 'Invalid Gallery image upload reference.' }, 400)
  }

  let resource
  try {
    resource = await lookupCloudinaryImage(publicId, config)
  } catch (error) {
    console.error('Unable to inspect the Cloudinary Gallery image.', error)
    if (error instanceof Error && /HTTP 404/.test(error.message)) {
      return jsonResponse({ error: 'Cloudinary could not find this Gallery image.' }, 404)
    }
    return jsonResponse({ error: 'Cloudinary could not verify the Gallery image.' }, 502)
  }

  const verified = verifyGalleryImageResource(resource, {
    publicId,
    uploadId,
    assetId,
    userId: access.user.id,
    folderMode,
    cloudName: config.cloudName,
  })
  if (!verified) {
    return jsonResponse({
      error: 'Image failed folder, ownership, format, size, or resolution verification.',
    }, 422)
  }

  return jsonResponse(verified)
})
