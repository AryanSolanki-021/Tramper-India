import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock, verifyAdminAccessMock } = vi.hoisted(() => ({
  supabaseMock: { functions: { invoke: vi.fn() }, from: vi.fn() },
  verifyAdminAccessMock: vi.fn(),
}))

vi.mock('../../lib/supabase', () => ({ supabase: supabaseMock }))
vi.mock('../auth', () => ({ verifyAdminAccess: verifyAdminAccessMock }))

import {
  MAX_GALLERY_IMAGE_SIZE,
  fetchPendingGalleryOrphanCleanupJobs,
  removeGalleryImage,
  updateGalleryImage,
  uploadGalleryImage,
  validateGalleryImageFile,
} from './galleryService'

describe('Gallery service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    verifyAdminAccessMock.mockResolvedValue({ status: 'authorized' })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('accepts supported formats and rejects unsupported or oversized files', () => {
    expect(() => validateGalleryImageFile({ type: 'image/webp', size: 10 })).not.toThrow()
    expect(() => validateGalleryImageFile({ type: 'image/gif', size: 10 })).toThrow('JPG, PNG or WebP')
    expect(() => validateGalleryImageFile({ type: 'image/jpeg', size: MAX_GALLERY_IMAGE_SIZE + 1 })).toThrow('10 MB')
  })

  it('requires an authorized administrator before requesting a Gallery signature', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 1200,
      height: 800,
      close: vi.fn(),
    })))
    verifyAdminAccessMock.mockResolvedValue({
      status: 'unauthorized',
      message: 'This account is not authorized.',
    })

    await expect(uploadGalleryImage({ type: 'image/jpeg', size: 100, name: 'gallery.jpg' }))
      .rejects.toThrow('not authorized')
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })

  it('verifies Cloudinary asset_id and persists it as cloudinary_asset_id', async () => {
    const formEntries = []
    let request
    class TestFormData {
      append(...args) { formEntries.push(args) }
    }
    class TestXMLHttpRequest {
      constructor() {
        this.upload = { addEventListener: vi.fn() }
        this.listeners = {}
        this.status = 200
      }
      open(method, url) { this.method = method; this.url = url }
      addEventListener(name, callback) { this.listeners[name] = callback }
      send(body) {
        request = this
        this.body = body
        this.responseText = JSON.stringify({
          public_id: 'gallery-11111111-2222-4333-8444-555555555555',
          asset_id: 'abcdef0123456789abcdef0123456789',
        })
        this.listeners.load()
      }
    }
    vi.stubGlobal('FormData', TestFormData)
    vi.stubGlobal('XMLHttpRequest', TestXMLHttpRequest)
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 1200,
      height: 800,
      close: vi.fn(),
    })))
    supabaseMock.functions.invoke
      .mockResolvedValueOnce({
        data: {
          cloud_name: 'tramper',
          api_key: 'public-key',
          signature: 'signed',
          expected_public_id: 'gallery-11111111-2222-4333-8444-555555555555',
          upload_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          upload_parameters: {
            public_id: 'gallery-11111111-2222-4333-8444-555555555555',
            timestamp: '123',
            upload_preset: 'gallery-images',
          },
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          public_id: 'gallery-11111111-2222-4333-8444-555555555555',
          asset_id: 'abcdef0123456789abcdef0123456789',
          secure_url: 'https://res.cloudinary.com/tramper/image/upload/gallery.jpg',
        },
        error: null,
      })

    const image = await uploadGalleryImage({ type: 'image/jpeg', size: 100, name: 'gallery.jpg' })

    expect(image).toEqual({
      cloudinary_public_id: 'gallery-11111111-2222-4333-8444-555555555555',
      cloudinary_asset_id: 'abcdef0123456789abcdef0123456789',
      upload_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      secure_url: 'https://res.cloudinary.com/tramper/image/upload/gallery.jpg',
    })
    expect(supabaseMock.functions.invoke).toHaveBeenNthCalledWith(2, 'cloudinary-sign-gallery-image', {
      body: {
        action: 'verify',
        public_id: 'gallery-11111111-2222-4333-8444-555555555555',
        asset_id: 'abcdef0123456789abcdef0123456789',
        upload_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      },
    })
    expect(request.url).toBe('https://api.cloudinary.com/v1_1/tramper/image/upload')
    expect(formEntries.map(([key]) => key)).toEqual([
      'file', 'public_id', 'timestamp', 'upload_preset', 'api_key', 'signature',
    ])
  })

  it('updates metadata only and uses the granted administrator column selection', async () => {
    const query = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { id: 'gallery-id' }, error: null }),
    }
    supabaseMock.from.mockReturnValue(query)

    await updateGalleryImage('gallery-id', {
      title: 'Edited title',
      caption: 'Edited caption',
      alt_text: 'A mountain lake',
      destination_id: null,
      is_published: true,
      sort_order: 2,
      cloudinary_public_id: 'attempted-change',
      cloudinary_asset_id: 'attempted-change',
      secure_url: 'https://invalid.example/image.jpg',
    })

    expect(query.update).toHaveBeenCalledWith({
      title: 'Edited title',
      caption: 'Edited caption',
      alt_text: 'A mountain lake',
      destination_id: null,
      is_published: true,
      sort_order: 2,
    })
    expect(query.select).toHaveBeenCalledWith(expect.stringContaining('cloudinary_asset_id'))
    expect(query.select.mock.calls[0][0]).not.toContain('cloudinary_upload_id')
  })

  it('invokes the recoverable permanent cleanup action with explicit confirmation', async () => {
    supabaseMock.functions.invoke.mockResolvedValue({
      data: { record_removed: true, cloudinary_asset_deleted: true, cleanup_status: 'complete' },
      error: null,
    })

    await removeGalleryImage('gallery-id', 'delete_asset')

    expect(supabaseMock.functions.invoke).toHaveBeenCalledWith('cloudinary-delete-gallery-image', {
      body: {
        action: 'delete_asset',
        gallery_image_id: 'gallery-id',
        confirm_permanent_deletion: true,
      },
    })
  })

  it('preserves retryable cleanup state from a partial Edge Function failure', async () => {
    const payload = {
      error: 'Cloudinary did not confirm image deletion.',
      cleanup_status: 'cleanup_failed',
      cleanup_error: 'Cloudinary timeout.',
      record_removed: false,
      cloudinary_asset_deleted: false,
    }
    const error = Object.assign(new Error('Edge Function returned a non-2xx status code'), {
      context: { clone: () => ({ json: async () => payload }) },
    })
    supabaseMock.functions.invoke.mockResolvedValue({ data: null, error })

    await expect(removeGalleryImage('gallery-id', 'delete_asset')).rejects.toMatchObject({
      cleanupStatus: 'cleanup_failed',
      cleanupError: 'Cloudinary timeout.',
      recordRemoved: false,
      cloudinaryAssetDeleted: false,
    })
  })

  it('loads persisted orphan cleanup jobs through the admin-only Edge Function', async () => {
    const jobs = [{ cloudinary_public_id: 'gallery-id', cleanup_status: 'cleanup_failed' }]
    supabaseMock.functions.invoke.mockResolvedValue({ data: { jobs }, error: null })

    await expect(fetchPendingGalleryOrphanCleanupJobs()).resolves.toEqual(jobs)
    expect(supabaseMock.functions.invoke).toHaveBeenCalledWith('cloudinary-delete-gallery-image', {
      body: { action: 'list_cleanup_jobs' },
    })
  })
})
