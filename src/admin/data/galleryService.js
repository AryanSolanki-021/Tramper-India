import { supabase } from '../../lib/supabase'
import { verifyAdminAccess } from '../auth'

export const MAX_GALLERY_IMAGE_SIZE = 10 * 1024 * 1024

const ACCEPTED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const ADMIN_GALLERY_COLUMNS = [
  'id',
  'cloudinary_public_id',
  'cloudinary_asset_id',
  'secure_url',
  'title',
  'caption',
  'alt_text',
  'destination_id',
  'is_published',
  'sort_order',
  'created_at',
  'updated_at',
  'deletion_status',
  'deletion_requested_at',
  'cleanup_error',
].join(', ')

export function validateGalleryImageFile(file) {
  if (!file || !ACCEPTED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Unsupported image. Choose a JPG, PNG or WebP file.')
  }
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_GALLERY_IMAGE_SIZE) {
    throw new Error('Image must be larger than 0 bytes and no larger than 10 MB.')
  }
}

export async function validateGalleryImageDimensions(file) {
  validateGalleryImageFile(file)
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
    const { width, height } = bitmap
    if (width < 320 || height < 320 || width > 6000 || height > 6000 || width * height > 40_000_000) {
      throw new Error('Image dimensions must be at least 320 × 320 and no larger than 6000 × 6000 or 40 megapixels.')
    }
    return { width, height }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Image dimensions')) throw error
    throw new Error('The selected file could not be decoded as an image.')
  } finally {
    bitmap?.close()
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function edgeFailurePayload(error) {
  const response = error?.context
  if (!response || typeof response.clone !== 'function') return null
  try {
    const payload = await response.clone().json()
    return isRecord(payload) ? payload : null
  } catch {
    return null
  }
}

function uploadToCloudinary(file, signing, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open(
      'POST',
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(signing.cloud_name)}/image/upload`,
    )
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.round((event.loaded / event.total) * 100))
      }
    })
    request.addEventListener('error', () => reject(new Error('Cloudinary upload failed. Check your connection and try again.')))
    request.addEventListener('abort', () => reject(new Error('Cloudinary upload was cancelled.')))
    request.addEventListener('load', () => {
      let result
      try {
        result = JSON.parse(request.responseText)
      } catch {
        reject(new Error('Cloudinary returned an unreadable upload response.'))
        return
      }
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(result?.error?.message || `Cloudinary upload failed (HTTP ${request.status}).`))
        return
      }
      if (typeof onProgress === 'function') onProgress(100)
      resolve(result)
    })

    const formData = new FormData()
    formData.append('file', file)
    for (const [key, value] of Object.entries(signing.upload_parameters)) {
      formData.append(key, String(value))
    }
    formData.append('api_key', signing.api_key)
    formData.append('signature', signing.signature)
    request.send(formData)
  })
}

export async function uploadGalleryImage(file, onProgress) {
  await validateGalleryImageDimensions(file)
  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can upload Gallery images.')
  }

  const { data: signing, error: signingError } = await supabase.functions.invoke(
    'cloudinary-sign-gallery-image',
    { body: { action: 'sign' } },
  )
  if (signingError) throw new Error(`Could not get a Gallery upload signature: ${signingError.message}`)
  if (!isRecord(signing)
    || typeof signing.cloud_name !== 'string'
    || typeof signing.api_key !== 'string'
    || typeof signing.signature !== 'string'
    || typeof signing.expected_public_id !== 'string'
    || typeof signing.upload_id !== 'string'
    || !isRecord(signing.upload_parameters)) {
    throw new Error(signing?.error || 'The Gallery signing function returned incomplete upload details.')
  }

  const uploaded = await uploadToCloudinary(file, signing, onProgress)
  if (uploaded.public_id !== signing.expected_public_id
    || typeof uploaded.asset_id !== 'string'
    || !/^[0-9a-f]{32}$/.test(uploaded.asset_id)) {
    throw new Error('Cloudinary returned an unexpected Gallery image reference.')
  }

  const orphanedImage = {
    cloudinary_public_id: uploaded.public_id,
    cloudinary_asset_id: uploaded.asset_id,
    upload_id: signing.upload_id,
  }
  try {
    const { data: verified, error: verificationError } = await supabase.functions.invoke(
      'cloudinary-sign-gallery-image',
      {
        body: {
          action: 'verify',
          public_id: uploaded.public_id,
          asset_id: uploaded.asset_id,
          upload_id: signing.upload_id,
        },
      },
    )
    if (verificationError) {
      const payload = await edgeFailurePayload(verificationError)
      throw new Error(`Cloudinary uploaded the image, but server verification failed: ${payload?.error || verificationError.message}`)
    }
    if (!isRecord(verified)
      || verified.public_id !== uploaded.public_id
      || verified.asset_id !== uploaded.asset_id
      || typeof verified.secure_url !== 'string'
      || !verified.secure_url.startsWith('https://')) {
      throw new Error(verified?.error || 'Cloudinary uploaded the image, but server verification returned invalid details.')
    }

    return {
      ...orphanedImage,
      secure_url: verified.secure_url,
    }
  } catch (verificationFailure) {
    verificationFailure.orphanedImage = orphanedImage
    throw verificationFailure
  }
}

function metadataPayload(input) {
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const caption = typeof input.caption === 'string' ? input.caption.trim() : ''
  const altText = typeof input.alt_text === 'string' ? input.alt_text.trim() : ''
  if (input.sort_order === '' || input.sort_order === null || input.sort_order === undefined) {
    throw new Error('Display order is required.')
  }
  const sortOrder = Number(input.sort_order)
  if (title.length > 120) throw new Error('Title must be 120 characters or fewer.')
  if (caption.length > 500) throw new Error('Caption must be 500 characters or fewer.')
  if (!altText || altText.length > 250) throw new Error('Alt text is required and must be 250 characters or fewer.')
  if (!Number.isInteger(sortOrder) || sortOrder < 0) throw new Error('Display order must be a whole number greater than or equal to zero.')
  return {
    title,
    caption,
    alt_text: altText,
    destination_id: input.destination_id || null,
    is_published: input.is_published === true,
    sort_order: sortOrder,
  }
}

export async function fetchAdminGalleryImages() {
  const { data, error } = await supabase
    .from('gallery_images')
    .select(ADMIN_GALLERY_COLUMNS)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

export async function fetchGalleryDestinations() {
  const { data, error } = await supabase
    .from('destinations')
    .select('id, name, is_published')
    .order('name', { ascending: true })
  if (error) throw error
  return data || []
}

export async function createGalleryImage(image, metadata) {
  const { data, error } = await supabase
    .from('gallery_images')
    .insert({
      cloudinary_public_id: image.cloudinary_public_id,
      cloudinary_asset_id: image.cloudinary_asset_id,
      secure_url: image.secure_url,
      ...metadataPayload(metadata),
    })
    .select(ADMIN_GALLERY_COLUMNS)
    .single()
  if (error) throw error
  return data
}

export async function updateGalleryImage(id, metadata) {
  const { data, error } = await supabase
    .from('gallery_images')
    .update(metadataPayload(metadata))
    .eq('id', id)
    .select(ADMIN_GALLERY_COLUMNS)
    .single()
  if (error) throw error
  return data
}

export async function removeGalleryImage(id, action = 'remove_record') {
  const { data, error } = await supabase.functions.invoke('cloudinary-delete-gallery-image', {
    body: {
      action,
      gallery_image_id: id,
      ...(action === 'delete_asset' ? { confirm_permanent_deletion: true } : {}),
    },
  })
  if (error) {
    const payload = await edgeFailurePayload(error)
    const failure = new Error(data?.error || payload?.error || error.message || 'The Gallery image could not be removed.')
    failure.recordRemoved = payload?.record_removed === true
    failure.cloudinaryAssetDeleted = payload?.cloudinary_asset_deleted === true
    failure.cleanupStatus = payload?.cleanup_status
    failure.cleanupError = payload?.cleanup_error
    throw failure
  }
  if (data?.error) throw new Error(data.error)
  return data
}

export async function removeOrphanedGalleryImage(image) {
  const { data, error } = await supabase.functions.invoke('cloudinary-delete-gallery-image', {
    body: {
      action: 'delete_orphan',
      public_id: image.cloudinary_public_id,
      asset_id: image.cloudinary_asset_id,
      upload_id: image.upload_id,
      confirm_permanent_deletion: true,
    },
  })
  if (error) {
    const payload = await edgeFailurePayload(error)
    throw new Error(data?.error || payload?.error || error.message || 'The orphaned Gallery upload could not be removed.')
  }
  if (data?.error) throw new Error(data.error)
  return data
}

export async function fetchPendingGalleryOrphanCleanupJobs() {
  const { data, error } = await supabase.functions.invoke('cloudinary-delete-gallery-image', {
    body: { action: 'list_cleanup_jobs' },
  })
  if (error) {
    const payload = await edgeFailurePayload(error)
    throw new Error(data?.error || payload?.error || error.message || 'The Gallery cleanup queue could not be loaded.')
  }
  if (!Array.isArray(data?.jobs)) {
    throw new Error(data?.error || 'The Gallery cleanup function returned an invalid cleanup queue.')
  }
  return data.jobs
}

export function galleryImageErrorMessage(error) {
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  if (error?.code === 'PGRST202') {
    return 'A required Gallery database function or Edge Function is unavailable. Apply the reviewed deletion migration and deploy the reviewed Gallery Edge Functions.'
  }
  if (['PGRST204', 'PGRST205', '42P01'].includes(error?.code)) {
    return 'The Gallery table or required columns are unavailable. Confirm the reviewed migration was applied and refresh the Supabase API schema cache.'
  }
  return error?.message || 'The Gallery image request failed. Please try again.'
}
