import { supabase } from '../lib/supabase'
import { verifyAdminAccess } from '../admin/auth'

export const MAX_HERO_VIDEO_SIZE = 100 * 1024 * 1024
export const MAX_HERO_VIDEO_DURATION = 30
export const MAX_HERO_VIDEO_WIDTH = 1920
export const MAX_HERO_VIDEO_HEIGHT = 1080
export const DEFAULT_HERO_IMAGE_URL = 'https://images.unsplash.com/photo-1500534623283-312aade485b7?auto=format&fit=crop&w=2200&q=85'

const HERO_MEDIA_ID = '00000000-0000-0000-0000-000000000001'
const HERO_MEDIA_COLUMNS = 'id, media_type, video_cloudinary_public_id, video_secure_url, poster_cloudinary_public_id, poster_secure_url, mobile_video_enabled, is_published, updated_at, updated_by'
const ACCEPTED_VIDEO_TYPE = 'video/mp4'

export function validateHeroVideoFile(file) {
  if (!file || file.type !== ACCEPTED_VIDEO_TYPE || !/\.mp4$/i.test(file.name || '')) {
    throw new Error('Unsupported video. Choose an MP4 file.')
  }
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_HERO_VIDEO_SIZE) {
    throw new Error('Video must be no larger than 100 MB.')
  }
}

export function validateHeroVideoMetadata({ duration, width, height }) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_HERO_VIDEO_DURATION) {
    throw new Error(`Video duration must be no longer than ${MAX_HERO_VIDEO_DURATION} seconds.`)
  }
  if (!Number.isInteger(width) || !Number.isInteger(height)
    || width < 640 || height < 360
    || width > MAX_HERO_VIDEO_WIDTH || height > MAX_HERO_VIDEO_HEIGHT) {
    throw new Error('Video resolution must be between 640×360 and 1920×1080.')
  }
}

function inspectVideoFile(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file)
    const video = document.createElement('video')
    const cleanUp = () => {
      URL.revokeObjectURL(objectUrl)
      video.removeAttribute('src')
      video.load()
    }
    const timeout = window.setTimeout(() => {
      cleanUp()
      reject(new Error('The video metadata could not be read. Try another MP4 file.'))
    }, 15000)

    video.preload = 'metadata'
    video.onloadedmetadata = () => {
      window.clearTimeout(timeout)
      const metadata = { duration: video.duration, width: video.videoWidth, height: video.videoHeight }
      cleanUp()
      try {
        validateHeroVideoMetadata(metadata)
        resolve(metadata)
      } catch (error) {
        reject(error)
      }
    }
    video.onerror = () => {
      window.clearTimeout(timeout)
      cleanUp()
      reject(new Error('The video metadata could not be read. Try another MP4 file.'))
    }
    video.src = objectUrl
  })
}

function cloudinaryUploadError(result, status, statusText) {
  return result?.error?.message || statusText || `HTTP ${status}`
}

export function validateHeroVideoUploadSignature(signedUpload) {
  if (!signedUpload?.cloud_name || !signedUpload?.api_key || !signedUpload?.signature
    || !signedUpload?.expected_public_id
    || !signedUpload?.upload_parameters
    || typeof signedUpload.upload_parameters !== 'object'
    || Array.isArray(signedUpload.upload_parameters)) {
    throw new Error('The video signing function returned incomplete upload details.')
  }

  const uploadParameters = signedUpload.upload_parameters
  const hasAssetFolder = Object.prototype.hasOwnProperty.call(uploadParameters, 'asset_folder')
  const hasFolder = Object.prototype.hasOwnProperty.call(uploadParameters, 'folder')
  const uploadKeys = Object.keys(uploadParameters).sort()
  const commonKeys = ['overwrite', 'public_id', 'timestamp', 'upload_preset']
  const expectedKeys = [...commonKeys, ...(hasAssetFolder ? ['asset_folder'] : [])].sort()
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  const expectedIdPattern = hasAssetFolder
    ? new RegExp(`^hero-${uuid}$`)
    : new RegExp(`^tramper/hero-media/hero-${uuid}$`)
  if (hasFolder
    || uploadKeys.length !== expectedKeys.length
    || uploadKeys.some((key, index) => key !== expectedKeys[index])
    || (hasAssetFolder && uploadParameters.asset_folder !== 'tramper/hero-media')
    || uploadParameters.overwrite !== 'false'
    || uploadParameters.public_id !== signedUpload.expected_public_id
    || !expectedIdPattern.test(signedUpload.expected_public_id)
    || !uploadParameters.timestamp
    || !uploadParameters.upload_preset) {
    throw new Error('The video signing function returned unexpected upload parameters.')
  }
  return signedUpload
}

function uploadWithProgress(cloudName, signedUpload, file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    const body = new FormData()
    body.append('file', file)
    for (const [key, value] of Object.entries(signedUpload.upload_parameters)) {
      body.append(key, String(value))
    }
    body.append('api_key', signedUpload.api_key)
    body.append('signature', signedUpload.signature)
    request.open('POST', `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/video/upload`)
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100))
    }
    request.onerror = () => reject(new Error('Cloudinary upload failed. Check your connection and try again.'))
    request.onabort = () => reject(new Error('Cloudinary upload was cancelled.'))
    request.onload = () => {
      let result
      try {
        result = JSON.parse(request.responseText)
      } catch {
        reject(new Error('Cloudinary returned an unreadable upload response.'))
        return
      }
      if (request.status < 200 || request.status >= 300) {
        reject(new Error(`Cloudinary upload failed: ${cloudinaryUploadError(result, request.status, request.statusText)}`))
        return
      }
      resolve(result)
    }
    request.send(body)
  })
}

export async function uploadHeroVideo(file, onProgress = () => {}) {
  validateHeroVideoFile(file)
  await inspectVideoFile(file)

  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can upload hero videos.')
  }

  const { data: signedUpload, error: signingError } = await supabase.functions.invoke(
    'cloudinary-sign-video',
    { body: { action: 'sign' } },
  )
  if (signingError) throw new Error(`Could not get a Cloudinary video signature: ${signingError.message}`)
  validateHeroVideoUploadSignature(signedUpload)

  const uploaded = await uploadWithProgress(signedUpload.cloud_name, signedUpload, file, onProgress)
  if (uploaded.public_id !== signedUpload.expected_public_id || !uploaded.secure_url) {
    throw new Error('Cloudinary returned an unexpected video reference.')
  }

  const { data: verified, error: verifyError } = await supabase.functions.invoke(
    'cloudinary-sign-video',
    { body: { action: 'verify', public_id: uploaded.public_id } },
  )
  if (verifyError) throw new Error(`The uploaded video could not be verified: ${verifyError.message}`)
  if (verified?.public_id !== uploaded.public_id || verified?.secure_url !== uploaded.secure_url) {
    throw new Error('Cloudinary verification did not match the uploaded video.')
  }

  return {
    video_cloudinary_public_id: verified.public_id,
    video_secure_url: verified.secure_url,
  }
}

export async function verifyExistingHeroVideo(publicId) {
  const normalizedPublicId = typeof publicId === 'string' ? publicId.trim() : ''
  if (!normalizedPublicId) throw new Error('Enter a Cloudinary public ID to verify.')

  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can verify hero videos.')
  }

  const { data, error } = await supabase.functions.invoke('cloudinary-sign-video', {
    body: { action: 'verify', public_id: normalizedPublicId },
  })
  if (error) {
    const response = error.context
    if (response && typeof response.clone === 'function') {
      const responseText = await response.clone().text()
      if (responseText) {
        let responseBody
        try {
          responseBody = JSON.parse(responseText)
        } catch {
          throw new Error(responseText)
        }
        const message = responseBody?.error || responseBody?.message
        throw new Error(typeof message === 'string' && message.trim() ? message : responseText)
      }
    }
    throw new Error(error.message || 'Hero video verification failed.')
  }

  if (!data || data.public_id !== normalizedPublicId
    || typeof data.secure_url !== 'string'
    || !data.secure_url.startsWith('https://')
    || !Number.isFinite(data.duration)
    || !Number.isFinite(data.width)
    || !Number.isFinite(data.height)
    || !Number.isFinite(data.bytes)) {
    throw new Error('The verification function returned incomplete video details.')
  }
  return data
}

export async function fetchPublishedHeroMedia() {
  const { data, error } = await supabase
    .from('site_hero_media')
    .select(HERO_MEDIA_COLUMNS)
    .eq('is_published', true)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function fetchAdminHeroMedia() {
  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can manage hero media.')
  }

  const { data, error } = await supabase
    .from('site_hero_media')
    .select(HERO_MEDIA_COLUMNS)
    .eq('id', HERO_MEDIA_ID)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function saveHeroMedia(settings) {
  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can publish hero media.')
  }
  if (!['image', 'video'].includes(settings.media_type)) {
    throw new Error('Choose an image or video background.')
  }
  if (!settings.poster_cloudinary_public_id || !settings.poster_secure_url) {
    throw new Error('Upload a fallback poster image before saving hero media.')
  }
  if (settings.media_type === 'video' && (!settings.video_cloudinary_public_id || !settings.video_secure_url)) {
    throw new Error('Upload and verify a hero video before selecting video mode.')
  }

  const row = {
    id: HERO_MEDIA_ID,
    media_type: settings.media_type,
    video_cloudinary_public_id: settings.media_type === 'video' ? settings.video_cloudinary_public_id : null,
    video_secure_url: settings.media_type === 'video' ? settings.video_secure_url : null,
    poster_cloudinary_public_id: settings.poster_cloudinary_public_id,
    poster_secure_url: settings.poster_secure_url,
    mobile_video_enabled: settings.mobile_video_enabled === true,
    is_published: settings.is_published === true,
    updated_by: access.user.id,
  }
  const { data, error } = await supabase
    .from('site_hero_media')
    .upsert(row, { onConflict: 'id' })
    .select(HERO_MEDIA_COLUMNS)
    .single()
  if (error) throw error
  return data
}

export async function retireHeroVideo(publicId) {
  const access = await verifyAdminAccess()
  if (access.status !== 'authorized') {
    throw new Error(access.message || 'Only authorized administrators can retire hero videos.')
  }
  const { data, error } = await supabase.functions.invoke(
    'cloudinary-delete-hero-video',
    { body: { public_id: publicId } },
  )
  if (error) throw new Error(`The previous video could not be retired: ${error.message}`)
  if (!data?.deleted) throw new Error('Cloudinary did not confirm deletion of the previous video.')
}

export function heroMediaErrorMessage(error) {
  if (error?.code === 'PGRST202') {
    return 'Hero media is not configured. Review and apply the site-hero-media SQL migration first.'
  }
  if (['PGRST204', 'PGRST205', '42P01'].includes(error?.code)) {
    return 'The site_hero_media table is unavailable. Confirm the SQL migration and refresh the Supabase API schema cache.'
  }
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  return error?.message || 'The hero media request failed. Please try again.'
}

export const defaultHeroMedia = {
  media_type: 'image',
  video_cloudinary_public_id: null,
  video_secure_url: null,
  poster_cloudinary_public_id: null,
  poster_secure_url: DEFAULT_HERO_IMAGE_URL,
  mobile_video_enabled: true,
  is_published: true,
}
