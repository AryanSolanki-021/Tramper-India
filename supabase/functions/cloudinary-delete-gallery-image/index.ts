import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  authorizeAdmin,
  cloudinaryConfig,
  CORS_HEADERS,
  getCloudinaryFolderMode,
  isJsonObject,
  jsonResponse,
  RateLimitServiceError,
  SupabaseEnvironmentError,
} from '../_shared/heroMedia.ts'
import {
  CLOUDINARY_REQUEST_TIMEOUT_MS,
  CloudinaryImageNotFoundError,
  destroyCloudinaryImage,
  galleryPublicIdPattern,
  lookupCloudinaryImage,
  verifyGalleryUploadOwnership,
  verifyGalleryImageResource,
} from '../_shared/galleryMedia.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ASSET_ID_PATTERN = /^[0-9a-f]{32}$/
const PUBLIC_ID_PATTERN = /^(gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tramper-india\/gallery\/gallery-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
type CleanupConfirmation = 'lookup_not_found' | 'destroy_not_found' | 'destroy_ok'

function createServiceClient(): SupabaseClient {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    throw new SupabaseEnvironmentError('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.')
  }
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

async function consumeGalleryDeleteLimit(client: SupabaseClient) {
  const { data: allowed, error } = await client.rpc('consume_gallery_image_rate_limit', {
    p_operation: 'delete',
  })
  if (error) {
    console.error('Unable to enforce the Gallery image deletion limit.', error)
    throw new RateLimitServiceError('Unable to enforce the Gallery image deletion limit.')
  }
  return allowed === true
}

function databaseErrorResponse(error: { code?: string; message?: string }) {
  const status = error.code === '42501' ? 403
    : error.code === 'P0002' ? 404
      : error.code === '23514' || error.code === '22023' ? 409
        : 503
  return jsonResponse({
    error: error.message || 'The Gallery deletion could not be completed.',
    retryable: status === 503,
  }, status)
}

async function markCleanupFailed(
  database: SupabaseClient,
  adminUserId: string,
  image: { id: string | null; publicId: string; assetId: string },
  claimToken: string,
  reason: string,
) {
  const { data, error } = await database.rpc('mark_gallery_image_cleanup_failed', {
    p_gallery_image_id: image.id,
    p_public_id: image.publicId,
    p_asset_id: image.assetId,
    p_cleanup_error: reason,
    p_admin_user_id: adminUserId,
    p_claim_token: claimToken,
  })
  if (error) {
    console.error('Cloudinary cleanup failed and its retry state could not be saved.', error)
    return false
  }
  return isJsonObject(data) && data.cleanup_status === 'cleanup_failed'
}

async function cleanupFailureResponse(
  database: SupabaseClient,
  adminUserId: string,
  image: { id: string | null; publicId: string; assetId: string },
  claimToken: string,
  reason: string,
  status = 502,
) {
  const failureSaved = await markCleanupFailed(database, adminUserId, image, claimToken, reason)
  return jsonResponse({
    error: failureSaved
      ? `${reason} The image is retained as a failed cleanup and can be retried.`
      : `${reason} Cleanup status could not be confirmed; the image reference is retained. Retry is safe.`,
    cleanup_status: failureSaved ? 'cleanup_failed' : 'pending_delete',
    cleanup_error: reason,
    record_removed: false,
    cloudinary_asset_deleted: false,
    retryable: true,
  }, status)
}

async function completeCleanup(
  database: SupabaseClient,
  adminUserId: string,
  image: { id: string | null; publicId: string; assetId: string },
  claimToken: string,
  confirmation: CleanupConfirmation,
  invalidationRequested: boolean,
) {
  const { data, error } = await database.rpc('complete_gallery_image_cleanup', {
    p_gallery_image_id: image.id,
    p_public_id: image.publicId,
    p_asset_id: image.assetId,
    p_admin_user_id: adminUserId,
    p_claim_token: claimToken,
    p_confirmation: confirmation,
  })
  if (error) {
    console.error('Cloudinary cleanup succeeded but its database finalization failed.', error)
    return jsonResponse({
      error: 'Cloudinary cleanup was confirmed, but the Gallery cleanup record could not be finalized. Retry cleanup; the retry is safe.',
      cleanup_status: 'pending_delete',
      record_removed: false,
      cloudinary_asset_deleted: true,
      retryable: true,
    }, 503)
  }
  if (!isJsonObject(data)) {
    return jsonResponse({
      error: 'Cloudinary cleanup was confirmed, but Supabase returned an invalid finalization response. Retry cleanup.',
      cleanup_status: 'pending_delete',
      record_removed: false,
      cloudinary_asset_deleted: true,
      retryable: true,
    }, 503)
  }
  return jsonResponse({
    ...data,
    cdn_invalidation_requested: invalidationRequested,
  })
}

async function claimCleanup(
  database: SupabaseClient,
  adminUserId: string,
  image: { id: string | null; publicId: string; assetId: string },
) {
  const { data, error } = await database.rpc('claim_gallery_image_cleanup', {
    p_gallery_image_id: image.id,
    p_public_id: image.publicId,
    p_asset_id: image.assetId,
    p_admin_user_id: adminUserId,
  })
  if (error) return { response: databaseErrorResponse(error) }
  if (!isJsonObject(data)) {
    return { response: jsonResponse({ error: 'Supabase returned an invalid cleanup claim.' }, 503) }
  }
  if (data.already_completed === true) {
    return {
      response: jsonResponse({
        record_removed: image.id !== null,
        cloudinary_asset_deleted: true,
        cleanup_status: 'complete',
        already_completed: true,
      }),
    }
  }
  if (data.claimed === false) {
    return {
      response: jsonResponse({
        error: 'Another cleanup request currently holds the lease. Retry after it expires if cleanup is still pending.',
        cleanup_status: 'pending_delete',
        lease_expires_at: data.lease_expires_at,
        retryable: true,
      }, 409),
    }
  }
  if (data.claimed !== true
    || typeof data.claim_token !== 'string'
    || !UUID_PATTERN.test(data.claim_token)) {
    return { response: jsonResponse({ error: 'Supabase returned an invalid cleanup lease.' }, 503) }
  }
  return { claimToken: data.claim_token }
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
  if (!isJsonObject(body)
    || (body.action !== 'remove_record'
      && body.action !== 'delete_asset'
      && body.action !== 'delete_orphan'
      && body.action !== 'list_cleanup_jobs')) {
    return jsonResponse({ error: 'A Gallery removal action is required.' }, 400)
  }

  let access
  try {
    access = await authorizeAdmin(request)
  } catch (error) {
    console.error('Unable to verify Gallery deletion administrator access.', error)
    if (error instanceof SupabaseEnvironmentError) {
      return jsonResponse({ error: 'Supabase Auth environment is not configured.' }, 503)
    }
    return jsonResponse({ error: 'Unable to verify administrator access.' }, 503)
  }
  if (!access) return jsonResponse({ error: 'Administrator authentication is required.' }, 401)
  if (!access.isAdmin) return jsonResponse({ error: 'Administrator access is required.' }, 403)

  let database: SupabaseClient
  try {
    database = createServiceClient()
  } catch (error) {
    console.error('Gallery deletion service configuration is incomplete.', error)
    return jsonResponse({ error: 'Gallery deletion is not configured. No records or assets were changed.' }, 503)
  }

  if (body.action === 'list_cleanup_jobs') {
    const { data: jobs, error } = await database.rpc('list_gallery_orphan_cleanup_jobs', {
      p_admin_user_id: access.user.id,
    })
    if (error) return databaseErrorResponse(error)
    if (!Array.isArray(jobs)) {
      return jsonResponse({ error: 'Supabase returned an invalid cleanup queue.' }, 503)
    }
    return jsonResponse({ jobs })
  }

  try {
    if (!await consumeGalleryDeleteLimit(access.client)) {
      return jsonResponse({ error: 'Gallery image deletion limit reached. Try again later.' }, 429)
    }
  } catch (error) {
    if (error instanceof RateLimitServiceError) return jsonResponse({ error: error.message }, 503)
    console.error('Unable to enforce the Gallery image deletion limit.', error)
    return jsonResponse({ error: 'Unable to enforce the Gallery image deletion limit.' }, 503)
  }

  if (body.action === 'delete_orphan') {
    const publicId = typeof body.public_id === 'string' ? body.public_id : ''
    const uploadId = typeof body.upload_id === 'string' ? body.upload_id : ''
    const assetId = typeof body.asset_id === 'string' ? body.asset_id : ''
    if (body.confirm_permanent_deletion !== true
      || !PUBLIC_ID_PATTERN.test(publicId)
      || !UUID_PATTERN.test(uploadId)
      || !ASSET_ID_PATTERN.test(assetId)) {
      return jsonResponse({ error: 'A valid upload reference and explicit deletion confirmation are required.' }, 400)
    }

    let config
    let folderMode
    try {
      config = cloudinaryConfig()
      folderMode = await getCloudinaryFolderMode(config)
    } catch (error) {
      console.error('Unable to verify Cloudinary Gallery configuration for orphan cleanup.', error)
      return jsonResponse({ error: 'Cloudinary could not verify the Gallery asset. Nothing was deleted.' }, 503)
    }
    if (!galleryPublicIdPattern(folderMode).test(publicId)) {
      return jsonResponse({ error: 'The image is outside the approved Gallery folder. Nothing was deleted.' }, 409)
    }

    const { data: cleanupJobs, error: jobsError } = await database.rpc('list_gallery_orphan_cleanup_jobs', {
      p_admin_user_id: access.user.id,
    })
    if (jobsError) return databaseErrorResponse(jobsError)
    if (!Array.isArray(cleanupJobs)) {
      return jsonResponse({ error: 'Supabase returned an invalid cleanup queue.' }, 503)
    }
    const existingJob = cleanupJobs.find((job) => isJsonObject(job)
      && job.cloudinary_public_id === publicId
      && job.cloudinary_asset_id === assetId
      && job.upload_id === uploadId)
    const ownerId = isJsonObject(existingJob) ? existingJob.owner_user_id : access.user.id
    if (typeof ownerId !== 'string' || !UUID_PATTERN.test(ownerId)) {
      return jsonResponse({ error: 'The persisted orphan cleanup has invalid ownership metadata.' }, 503)
    }

    let resource: unknown
    try {
      resource = await lookupCloudinaryImage(publicId, config, CLOUDINARY_REQUEST_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof CloudinaryImageNotFoundError) {
        if (!isJsonObject(existingJob)) {
          return jsonResponse({
            record_removed: false,
            cloudinary_asset_deleted: true,
            cleanup_status: 'complete',
            already_missing: true,
            cleanup_job_found: false,
          })
        }

        const { data: reservation, error: reserveError } = await database.rpc('begin_gallery_orphan_cleanup', {
          p_public_id: publicId,
          p_asset_id: assetId,
          p_secure_url: existingJob.secure_url,
          p_upload_id: uploadId,
          p_owner_user_id: ownerId,
          p_admin_user_id: access.user.id,
        })
        if (reserveError) return databaseErrorResponse(reserveError)
        if (!isJsonObject(reservation)) {
          return jsonResponse({ error: 'Supabase returned an invalid orphan cleanup reservation.' }, 503)
        }
        if (reservation.already_completed === true) {
          return jsonResponse({
            record_removed: false,
            cloudinary_asset_deleted: true,
            cleanup_status: 'complete',
            already_completed: true,
            already_missing: true,
          })
        }

        const orphan = { id: null, publicId, assetId }
        const claim = await claimCleanup(database, access.user.id, orphan)
        if ('response' in claim) return claim.response
        return await completeCleanup(
          database,
          access.user.id,
          orphan,
          claim.claimToken,
          'lookup_not_found',
          false,
        )
      }
      console.error('Unable to inspect the orphaned Cloudinary Gallery asset.', error)
      return jsonResponse({ error: 'Cloudinary could not verify the orphaned image. Nothing was deleted.' }, 502)
    }
    const ownership = verifyGalleryUploadOwnership(resource, {
      publicId,
      uploadId,
      assetId,
      userId: ownerId,
      folderMode,
      cloudName: config.cloudName,
    })
    if (!ownership) {
      return jsonResponse({ error: 'Upload ownership verification failed. Nothing was deleted.' }, 409)
    }

    const { data: reservation, error: reserveError } = await database.rpc('begin_gallery_orphan_cleanup', {
      p_public_id: publicId,
      p_asset_id: assetId,
      p_secure_url: ownership.secure_url,
      p_upload_id: uploadId,
      p_owner_user_id: ownerId,
      p_admin_user_id: access.user.id,
    })
    if (reserveError) return databaseErrorResponse(reserveError)
    if (!isJsonObject(reservation)) {
      return jsonResponse({ error: 'Supabase returned an invalid orphan cleanup reservation.' }, 503)
    }
    if (reservation.already_completed === true) {
      return jsonResponse({
        error: 'Supabase records this orphan cleanup as complete, but Cloudinary still returns the asset. It was not deleted; investigate this mismatch before retrying.',
        cleanup_status: 'complete',
        record_removed: false,
        cloudinary_asset_deleted: false,
        retryable: false,
      }, 409)
    }

    const orphan = { id: null, publicId, assetId }
    const claim = await claimCleanup(database, access.user.id, orphan)
    if ('response' in claim) return claim.response
    try {
      const deletion = await destroyCloudinaryImage(publicId, config)
      const confirmation: CleanupConfirmation = deletion.result === 'not_found' ? 'destroy_not_found' : 'destroy_ok'
      return await completeCleanup(
        database,
        access.user.id,
        orphan,
        claim.claimToken,
        confirmation,
        deletion.invalidationRequested,
      )
    } catch (error) {
      console.error('Unable to delete the orphaned Cloudinary Gallery asset.', error)
      return await cleanupFailureResponse(
        database,
        access.user.id,
        orphan,
        claim.claimToken,
        'Cloudinary did not confirm orphan cleanup.',
      )
    }
  }

  const galleryImageId = typeof body.gallery_image_id === 'string' ? body.gallery_image_id : ''
  if (!UUID_PATTERN.test(galleryImageId)) {
    return jsonResponse({ error: 'A valid Gallery image ID is required.' }, 400)
  }

  if (body.action === 'remove_record') {
    const { data, error } = await database.rpc('remove_gallery_image_from_gallery', {
      p_gallery_image_id: galleryImageId,
      p_admin_user_id: access.user.id,
    })
    if (error) return databaseErrorResponse(error)
    if (!isJsonObject(data)) return jsonResponse({ error: 'Supabase returned an invalid Gallery removal response.' }, 503)
    return jsonResponse(data)
  }

  if (body.confirm_permanent_deletion !== true) {
    return jsonResponse({ error: 'Explicit confirmation is required to permanently delete this Cloudinary asset.' }, 400)
  }

  const { data: reservation, error: reserveError } = await database.rpc('begin_gallery_image_cleanup', {
    p_gallery_image_id: galleryImageId,
    p_admin_user_id: access.user.id,
  })
  if (reserveError) return databaseErrorResponse(reserveError)
  if (!isJsonObject(reservation)
    || typeof reservation.cloudinary_public_id !== 'string'
    || typeof reservation.cloudinary_asset_id !== 'string'
    || typeof reservation.secure_url !== 'string') {
    return jsonResponse({ error: 'Supabase returned an invalid Gallery cleanup reservation.' }, 503)
  }
  if (reservation.already_completed === true) {
    return jsonResponse({
      record_removed: true,
      cloudinary_asset_deleted: true,
      cleanup_status: 'complete',
      already_completed: true,
    })
  }

  const image = {
    id: galleryImageId,
    publicId: reservation.cloudinary_public_id,
    assetId: reservation.cloudinary_asset_id,
  }
  let config
  let folderMode
  try {
    config = cloudinaryConfig()
    folderMode = await getCloudinaryFolderMode(config)
  } catch (error) {
    console.error('Unable to verify Cloudinary Gallery configuration.', error)
    return jsonResponse({
      error: 'Cloudinary is not configured; no asset was deleted and the Gallery reference was retained.',
      cleanup_status: 'pending_delete',
      record_removed: false,
      cloudinary_asset_deleted: false,
      retryable: true,
    }, 503)
  }
  if (!galleryPublicIdPattern(folderMode).test(image.publicId)) {
    return jsonResponse({
      error: 'The image is outside the approved Gallery folder. No asset was deleted and the Gallery reference was retained.',
      cleanup_status: 'pending_delete',
      record_removed: false,
      cloudinary_asset_deleted: false,
      retryable: false,
    }, 409)
  }
  const claim = await claimCleanup(database, access.user.id, image)
  if ('response' in claim) return claim.response

  let resource: unknown
  try {
    resource = await lookupCloudinaryImage(image.publicId, config, CLOUDINARY_REQUEST_TIMEOUT_MS)
  } catch (error) {
    if (error instanceof CloudinaryImageNotFoundError) {
      return await completeCleanup(
        database,
        access.user.id,
        image,
        claim.claimToken,
        'lookup_not_found',
        false,
      )
    }
    console.error('Unable to inspect the Cloudinary Gallery asset before deletion.', error)
    return await cleanupFailureResponse(
      database,
      access.user.id,
      image,
      claim.claimToken,
      'Cloudinary could not verify the image.',
    )
  }

  const verified = verifyGalleryImageResource(resource, {
    publicId: image.publicId,
    assetId: image.assetId,
    folderMode,
    cloudName: config.cloudName,
  })
  if (!verified || verified.secure_url !== reservation.secure_url) {
    return await cleanupFailureResponse(
      database,
      access.user.id,
      image,
      claim.claimToken,
      'Cloudinary ownership verification failed.',
      409,
    )
  }

  try {
    const deletion = await destroyCloudinaryImage(image.publicId, config)
    const confirmation: CleanupConfirmation = deletion.result === 'not_found' ? 'destroy_not_found' : 'destroy_ok'
    return await completeCleanup(
      database,
      access.user.id,
      image,
      claim.claimToken,
      confirmation,
      deletion.invalidationRequested,
    )
  } catch (error) {
    console.error('Cloudinary Gallery asset cleanup did not complete.', error)
    return await cleanupFailureResponse(
      database,
      access.user.id,
      image,
      claim.claimToken,
      'Cloudinary did not confirm image deletion.',
    )
  }
})
