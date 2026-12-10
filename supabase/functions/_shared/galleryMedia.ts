import {
  cloudinaryConfig,
  cloudinarySignature,
  type CloudinaryFolderMode,
} from './heroMedia.ts'

export const GALLERY_FOLDER = 'tramper-india/gallery'
export const MAX_GALLERY_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_IMAGE_DIMENSION = 6000
const MAX_IMAGE_PIXELS = 40_000_000
const ALLOWED_IMAGE_FORMATS = new Set(['jpg', 'jpeg', 'png', 'webp'])
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const CLOUDINARY_REQUEST_TIMEOUT_MS = 30_000

export type GalleryCloudinaryConfig = ReturnType<typeof cloudinaryConfig>

export class CloudinaryImageNotFoundError extends Error {}

async function fetchCloudinary(input: string | URL, init: RequestInit, timeoutMs?: number) {
  if (timeoutMs === undefined) return await fetch(input, init)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

export function galleryPublicIdPattern(mode: CloudinaryFolderMode) {
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  const prefix = mode === 'dynamic' ? '' : `${GALLERY_FOLDER.replaceAll('/', '\\/')}/`
  return new RegExp(`^${prefix}gallery-${uuid}$`)
}

export async function lookupCloudinaryImage(
  publicId: string,
  config: GalleryCloudinaryConfig,
  timeoutMs?: number,
) {
  const encodedPublicId = publicId.split('/').map(encodeURIComponent).join('/')
  const endpoint = new URL(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}` +
    `/resources/image/upload/${encodedPublicId}`,
  )
  endpoint.searchParams.set('context', 'true')

  const response = await fetchCloudinary(endpoint, {
    headers: {
      Authorization: `Basic ${btoa(`${config.apiKey}:${config.apiSecret}`)}`,
    },
  }, timeoutMs)
  if (!response.ok) {
    if (response.status === 404) {
      throw new CloudinaryImageNotFoundError('Cloudinary image lookup failed: HTTP 404')
    }
    throw new Error(`Cloudinary image lookup failed: HTTP ${response.status}`)
  }
  return await response.json() as unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function verifyGalleryUploadOwnership(
  value: unknown,
  expected: {
    publicId: string
    uploadId?: string
    assetId: string
    userId?: string
    folderMode: CloudinaryFolderMode
    cloudName: string
  },
) {
  if (!isRecord(value)) return null
  const context = isRecord(value.context) && isRecord(value.context.custom)
    ? value.context.custom
    : {}
  const ownerId = context.gallery_owner
  const secureUrl = value.secure_url
  const assetId = value.asset_id
  const inApprovedFolder = expected.folderMode === 'dynamic'
    ? value.asset_folder === GALLERY_FOLDER
    : expected.publicId.startsWith(`${GALLERY_FOLDER}/`)

  if (value.resource_type !== 'image'
    || value.public_id !== expected.publicId
    || !galleryPublicIdPattern(expected.folderMode).test(expected.publicId)
    || !inApprovedFolder
    || typeof ownerId !== 'string'
    || !UUID_PATTERN.test(ownerId)
    || (expected.userId !== undefined && ownerId !== expected.userId)
    || (expected.uploadId !== undefined && context.gallery_upload_id !== expected.uploadId)
    || typeof assetId !== 'string'
    || !/^[0-9a-f]{32}$/.test(assetId)
    || assetId !== expected.assetId
    || typeof secureUrl !== 'string'
    || !secureUrl.startsWith(`https://res.cloudinary.com/${expected.cloudName}/image/upload/`)) {
    return null
  }
  return {
    public_id: expected.publicId,
    asset_id: assetId,
    ...(expected.uploadId ? { upload_id: expected.uploadId } : {}),
    secure_url: secureUrl,
  }
}

export function verifyGalleryImageResource(
  value: unknown,
  expected: {
    publicId: string
    uploadId?: string
    assetId: string
    userId?: string
    folderMode: CloudinaryFolderMode
    cloudName: string
  },
) {
  if (!isRecord(value)) return null
  const ownership = verifyGalleryUploadOwnership(value, expected)
  if (!ownership) return null
  const format = typeof value.format === 'string' ? value.format.toLowerCase() : ''
  const width = value.width
  const height = value.height
  const bytes = value.bytes
  if (!ALLOWED_IMAGE_FORMATS.has(format)
    || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_GALLERY_IMAGE_BYTES
    || typeof width !== 'number' || !Number.isInteger(width) || width < 320 || width > MAX_IMAGE_DIMENSION
    || typeof height !== 'number' || !Number.isInteger(height) || height < 320 || height > MAX_IMAGE_DIMENSION
    || width * height > MAX_IMAGE_PIXELS) {
    return null
  }

  return {
    ...ownership,
    format,
    bytes,
    width,
    height,
  }
}

export async function destroyCloudinaryImage(
  publicId: string,
  config: GalleryCloudinaryConfig,
) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = await cloudinarySignature({ invalidate: 'true', public_id: publicId, timestamp }, config.apiSecret)
  const body = new URLSearchParams({
    api_key: config.apiKey,
    invalidate: 'true',
    public_id: publicId,
    timestamp,
    signature,
  })
  const response = await fetchCloudinary(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/destroy`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    },
    CLOUDINARY_REQUEST_TIMEOUT_MS,
  )
  const result: unknown = await response.json()
  if (response.ok && isRecord(result) && result.result === 'not found') {
    return { result: 'not_found' as const, invalidationRequested: false }
  }
  if (!response.ok || !isRecord(result) || result.result !== 'ok') {
    throw new Error(`Cloudinary did not confirm image deletion (HTTP ${response.status}).`)
  }
  return { result: 'deleted' as const, invalidationRequested: true }
}
