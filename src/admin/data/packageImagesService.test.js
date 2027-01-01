import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock, verifyAdminAccessMock } = vi.hoisted(() => ({
  supabaseMock: {
    functions: { invoke: vi.fn() },
    rpc: vi.fn(),
  },
  verifyAdminAccessMock: vi.fn(),
}))

vi.mock('../../lib/supabase', () => ({ supabase: supabaseMock }))
vi.mock('../auth', () => ({ verifyAdminAccess: verifyAdminAccessMock }))

import {
  packageImageErrorMessage,
  savePackageImages,
  uploadPackageHotelImage,
  uploadPackageImage,
  validatePackageHotelImageFile,
  validatePackageItineraryImageFile,
  validatePackageImageFile,
} from './packageImagesService'

describe('package image service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    verifyAdminAccessMock.mockResolvedValue({ status: 'authorized' })
  })

  it('rejects unsupported and oversized files before requesting a signature', async () => {
    expect(() => validatePackageImageFile({ type: 'image/gif', size: 10 }))
      .toThrow('Unsupported image')
    expect(() => validatePackageImageFile({ type: 'image/jpeg', size: 5 * 1024 * 1024 + 1 }))
      .toThrow('no larger than 5 MB')
    await expect(uploadPackageImage({ type: 'image/gif', size: 10 })).rejects.toThrow('Unsupported image')
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })

  it('enforces the strict 512,000-byte itinerary photo limit without changing main image validation', () => {
    expect(() => validatePackageItineraryImageFile({ type: 'image/jpeg', size: 512_000 })).not.toThrow()
    expect(() => validatePackageItineraryImageFile({ type: 'image/jpeg', size: 512_001 }))
      .toThrow('Itinerary photo must be 500 KB or smaller.')
    expect(() => validatePackageItineraryImageFile({ type: 'image/gif', size: 10 }))
      .toThrow('Unsupported image')
    expect(() => validatePackageImageFile({ type: 'image/jpeg', size: 512_001 })).not.toThrow()
  })

  it('enforces the same strict limit for room photos before requesting an upload signature', async () => {
    expect(() => validatePackageHotelImageFile({ type: 'image/jpeg', size: 512_000 })).not.toThrow()
    expect(() => validatePackageHotelImageFile({ type: 'image/jpeg', size: 512_001 }))
      .toThrow('Hotel room photo must be 500 KB or smaller.')
    await expect(uploadPackageHotelImage({ type: 'image/jpeg', size: 512_001 }))
      .rejects.toThrow('Hotel room photo must be 500 KB or smaller.')
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })

  it('requires an authorized administrator before invoking the signing function', async () => {
    verifyAdminAccessMock.mockResolvedValue({
      status: 'unauthorized',
      message: 'This account is not authorized.',
    })

    await expect(uploadPackageImage({ type: 'image/jpeg', size: 10 })).rejects.toThrow('not authorized')
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })

  it('uses the signature parameters only and retains the Cloudinary image references', async () => {
    const formEntries = []
    let request
    class TestFormData {
      append(...args) {
        formEntries.push(args)
      }
    }
    vi.stubGlobal('FormData', TestFormData)
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      request = options
      return {
        ok: true,
        json: async () => ({
          secure_url: 'https://res.cloudinary.com/tramper/image/upload/sample.jpg',
          public_id: 'packages/sample',
        }),
      }
    }))
    supabaseMock.functions.invoke.mockResolvedValue({
      data: {
        cloud_name: 'tramper',
        api_key: 'public-api-key',
        timestamp: 123,
        upload_preset: 'tramper_admin_images',
        signature: 'signed-value',
      },
      error: null,
    })

    const file = { type: 'image/jpeg', size: 10, name: 'sample.jpg' }
    await expect(uploadPackageImage(file)).resolves.toEqual({
      cloudinary_public_id: 'packages/sample',
      secure_url: 'https://res.cloudinary.com/tramper/image/upload/sample.jpg',
    })

    expect(supabaseMock.functions.invoke).toHaveBeenCalledWith('cloudinary-sign-upload', { body: {} })
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.cloudinary.com/v1_1/tramper/image/upload',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(formEntries.map(([key]) => key)).toEqual([
      'file', 'api_key', 'timestamp', 'upload_preset', 'signature',
    ])
    expect(formEntries[0][1]).toBe(file)
    expect(request.body).toBeInstanceOf(TestFormData)
  })

  it('saves only Cloudinary references in the supplied gallery order', async () => {
    const packageTimestamp = '2026-12-19T00:00:00.000Z'
    const savedTimestamp = '2026-12-19T00:00:00.000001Z'
    supabaseMock.rpc.mockResolvedValue({ data: { updated_at: savedTimestamp }, error: null })
    await expect(savePackageImages('package-uuid', [
      { cloudinary_public_id: 'cover-id', secure_url: 'https://cdn.test/cover.jpg', image_type: 'cover', alt_text: 'Cover' },
      { cloudinary_public_id: 'first-id', secure_url: 'https://cdn.test/first.jpg', image_type: 'gallery', alt_text: 'First' },
      { cloudinary_public_id: null, secure_url: 'https://legacy.test/old.jpg', image_type: 'gallery' },
      { cloudinary_public_id: 'second-id', secure_url: 'https://cdn.test/second.jpg', image_type: 'gallery', alt_text: 'Second' },
    ], packageTimestamp)).resolves.toBe(savedTimestamp)

    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_images_v2', {
      p_package_id: 'package-uuid',
      p_expected_updated_at: packageTimestamp,
      p_images: [
        {
          cloudinary_public_id: 'cover-id',
          secure_url: 'https://cdn.test/cover.jpg',
          alt_text: 'Cover',
          image_type: 'cover',
          sort_order: 0,
        },
        {
          cloudinary_public_id: 'first-id',
          secure_url: 'https://cdn.test/first.jpg',
          alt_text: 'First',
          image_type: 'gallery',
          sort_order: 0,
        },
        {
          cloudinary_public_id: 'second-id',
          secure_url: 'https://cdn.test/second.jpg',
          alt_text: 'Second',
          image_type: 'gallery',
          sort_order: 2,
        },
      ],
    })
  })

  it('requires and returns the package timestamp used by the optimistic image save', async () => {
    await expect(savePackageImages('package-uuid', [], null)).rejects.toThrow('Reload the package')
    expect(supabaseMock.rpc).not.toHaveBeenCalled()

    supabaseMock.rpc.mockResolvedValue({ data: {}, error: null })
    await expect(savePackageImages('package-uuid', [], '2026-12-19T00:00:00.000Z'))
      .rejects.toThrow(/updated package timestamp/)
  })

  it('maps missing image migration and permission failures to actionable messages', () => {
    expect(packageImageErrorMessage({ code: 'PGRST202' })).toContain('package-images SQL migration')
    expect(packageImageErrorMessage({ code: '42501', message: 'permission denied' })).toContain('permission denied')
  })
})
