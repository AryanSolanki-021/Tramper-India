import {
  authorizeAdmin,
  CORS_HEADERS,
  consumeRateLimit,
  destroyCloudinaryVideo,
  getCloudinaryVideo,
  heroPublicIdPattern,
  isJsonObject,
  jsonResponse,
  RateLimitServiceError,
  SupabaseEnvironmentError,
} from '../_shared/heroMedia.ts'

const PUBLIC_ID_PATTERN = /^(hero-|tramper\/hero-media\/hero-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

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
  const publicId = String(body.public_id || '')
  if (!PUBLIC_ID_PATTERN.test(publicId)) {
    return jsonResponse({ error: 'Invalid hero video reference.' }, 400)
  }

  let access
  try {
    access = await authorizeAdmin(request)
  } catch (error) {
    console.error('Unable to verify hero video deletion administrator access.', error)
    if (error instanceof SupabaseEnvironmentError) {
      return jsonResponse({ error: 'Supabase Auth environment is not configured.' }, 503)
    }
    return jsonResponse({ error: 'Unable to verify administrator access.' }, 503)
  }
  if (!access) return jsonResponse({ error: 'Administrator authentication is required.' }, 401)
  if (!access.isAdmin) return jsonResponse({ error: 'Administrator access is required.' }, 403)

  try {
    const allowed = await consumeRateLimit(access.client, 'delete')
    if (!allowed) return jsonResponse({ error: 'Hero video request limit reached. Try again later.' }, 429)
  } catch (error) {
    if (error instanceof RateLimitServiceError) {
      return jsonResponse({ error: error.message }, 503)
    }
    console.error('Unable to enforce the hero video deletion request limit.', error)
    return jsonResponse({ error: 'Unable to enforce the hero video deletion request limit.' }, 503)
  }

  let resource
  let config
  let folderMode
  try {
    ({ resource, config, folderMode } = await getCloudinaryVideo(publicId))
  } catch (error) {
    console.error('Unable to inspect the Cloudinary hero video before deletion.', error)
    return jsonResponse({ error: 'Cloudinary could not verify the video before deletion.' }, 502)
  }
  if (!heroPublicIdPattern(folderMode).test(publicId)
    || !resource
    || resource.resource_type !== 'video'
    || resource.public_id !== publicId
    || (folderMode === 'dynamic' && resource.asset_folder !== 'tramper/hero-media')) {
    return jsonResponse({ error: 'The requested video is not in the approved hero-media folder.' }, 404)
  }

  const { data: heroRows, error: heroError } = await access.client
    .from('site_hero_media')
    .select('video_cloudinary_public_id, poster_cloudinary_public_id')
    .limit(1)
  if (heroError) {
    console.error('Unable to check hero media references before deletion.', heroError)
    return jsonResponse({ error: 'Could not verify hero media references; the video was not deleted.' }, 503)
  }
  const isReferencedByHero = (heroRows || []).some((row) =>
    row.video_cloudinary_public_id === publicId || row.poster_cloudinary_public_id === publicId)
  if (isReferencedByHero) {
    return jsonResponse({ error: 'The video is still referenced by hero media and cannot be deleted.' }, 409)
  }

  const { data: packageRows, error: packageError } = await access.client
    .from('package_images')
    .select('cloudinary_public_id')
    .eq('cloudinary_public_id', publicId)
    .limit(1)
  if (packageError) {
    console.error('Unable to check package media references before deletion.', packageError)
    return jsonResponse({ error: 'Could not verify media references; the video was not deleted.' }, 503)
  }
  if (packageRows?.length) {
    return jsonResponse({ error: 'The video is referenced by package media and cannot be deleted.' }, 409)
  }

  try {
    await destroyCloudinaryVideo(publicId, config.apiKey, config.apiSecret, config.cloudName)
  } catch (error) {
    console.error('Unable to delete the Cloudinary hero video.', error)
    return jsonResponse({ error: 'Cloudinary did not confirm video deletion.' }, 502)
  }
  return jsonResponse({ deleted: true })
})
