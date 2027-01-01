import { supabase } from '../../lib/supabase'
import { verifyAdminAccess } from '../auth'

export const MAX_PACKAGE_IMAGE_SIZE = 5 * 1024 * 1024
export const MAX_PACKAGE_ITINERARY_IMAGE_SIZE = 512_000

const ACCEPTED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const PACKAGE_IMAGE_COLUMNS = 'package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order'

function valueFrom(data, ...keys) {
  for (const key of keys) {
    if (data?.[key] !== undefined && data[key] !== null) return data[key]
  }
  return undefined
}

export function validatePackageImageFile(file) {
  if (!file || !ACCEPTED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Unsupported image. Choose a JPG, PNG or WebP file.')
  }
  if (file.size > MAX_PACKAGE_IMAGE_SIZE) {
    throw new Error('Image is too large. Choose a file no larger than 5 MB.')
  }
}

export function validatePackageItineraryImageFile(file) {
  validatePackageSmallPhotoFile(file, 'Itinerary photo')
}

export function validatePackageHotelImageFile(file) {
  validatePackageSmallPhotoFile(file, 'Hotel room photo')
}

function validatePackageSmallPhotoFile(file, label) {
  if (!file || !ACCEPTED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Unsupported image. Choose a JPG, PNG or WebP file.')
  }
  if (file.size > MAX_PACKAGE_ITINERARY_IMAGE_SIZE) {
    throw new Error(`${label} must be 500 KB or smaller.`)
  }
}

export async function uploadPackageImage(file) {
  validatePackageImageFile(file)

  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can upload package images.')
  }

  const { data, error } = await supabase.functions.invoke('cloudinary-sign-upload', {
    body: { file_type: file.type, file_size: file.size },
  })
  if (error) {
    throw new Error(`Could not get a Cloudinary upload signature: ${error.message}`)
  }

  const signedData = data?.upload || data?.credentials || data?.data || data
  const cloudName = valueFrom(signedData, 'cloud_name', 'cloudName', 'cloudinary_cloud_name')
  const apiKey = valueFrom(signedData, 'api_key', 'apiKey', 'cloudinary_api_key')
  const timestamp = valueFrom(signedData, 'timestamp')
  const uploadPreset = valueFrom(signedData, 'upload_preset', 'uploadPreset', 'signed_preset', 'signedPreset', 'signed_upload_preset')
  const signature = valueFrom(signedData, 'signature')
  if (!cloudName || !apiKey || !timestamp || !uploadPreset || !signature) {
    throw new Error('The Cloudinary signing function returned incomplete upload details.')
  }

  const formData = new FormData()
  formData.append('file', file)
  formData.append('api_key', String(apiKey))
  formData.append('timestamp', String(timestamp))
  formData.append('upload_preset', String(uploadPreset))
  formData.append('signature', String(signature))

  let response
  try {
    response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`, {
      method: 'POST',
      body: formData,
    })
  } catch (error) {
    throw new Error(`Cloudinary upload failed: ${error.message || 'Network request failed.'}`)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('Cloudinary returned an unreadable upload response.')
  }
  if (!response.ok) {
    throw new Error(`Cloudinary upload failed: ${result?.error?.message || response.statusText || `HTTP ${response.status}`}`)
  }
  if (typeof result?.secure_url !== 'string'
    || !result.secure_url.startsWith('https://')
    || typeof result?.public_id !== 'string'
    || !result.public_id) {
    throw new Error('Cloudinary did not return an image URL and public ID.')
  }

  return {
    cloudinary_public_id: result.public_id,
    secure_url: result.secure_url,
  }
}

export async function uploadPackageHotelImage(file) {
  validatePackageHotelImageFile(file)
  return uploadPackageImage(file)
}

export async function fetchPackageImages(packageId) {
  const { data, error } = await supabase
    .from('package_images')
    .select(PACKAGE_IMAGE_COLUMNS)
    .eq('package_id', packageId)
    .order('sort_order', { ascending: true })

  if (error) throw error
  return data
}

export async function savePackageImages(packageId, images, expectedUpdatedAt) {
  if (!packageId) throw new Error('Save the package before saving its images.')
  if (!expectedUpdatedAt) throw new Error('Reload the package before saving its images.')

  let nextGalleryOrder = 0
  const rows = []
  for (const image of images) {
    const sortOrder = image.image_type === 'cover'
      ? 0
      : Number.isInteger(image.sort_order)
        ? image.sort_order
        : nextGalleryOrder
    if (image.image_type === 'gallery') nextGalleryOrder = Math.max(nextGalleryOrder, sortOrder + 1)
    if (image.cloudinary_public_id && image.secure_url) {
      rows.push({
        cloudinary_public_id: image.cloudinary_public_id,
        secure_url: image.secure_url,
        alt_text: image.alt_text?.trim() || 'Package image',
        image_type: image.image_type,
        sort_order: sortOrder,
      })
    }
  }

  const { data, error } = await supabase.rpc('save_admin_package_images_v2', {
    p_package_id: packageId,
    p_images: rows,
    p_expected_updated_at: expectedUpdatedAt,
  })
  if (error) throw error
  if (typeof data?.updated_at !== 'string' || !Number.isFinite(Date.parse(data.updated_at))) {
    throw new Error('Supabase did not return the updated package timestamp after saving its images.')
  }
  return data.updated_at
}

export function packageImageErrorMessage(error) {
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  if (error?.code === 'PGRST202') {
    return 'Package image saving is not configured. Apply the package-images SQL migration, then try again.'
  }
  if (['PGRST204', 'PGRST205', '42P01'].includes(error?.code)) {
    return 'The package_images table or required columns are unavailable. Confirm its schema and refresh the Supabase API schema cache.'
  }
  return error?.message || 'The package image request failed. Please try again.'
}
