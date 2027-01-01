import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock, verifyAdminAccessMock } = vi.hoisted(() => ({
  supabaseMock: { functions: { invoke: vi.fn() }, from: vi.fn() },
  verifyAdminAccessMock: vi.fn(),
}))

vi.mock('../lib/supabase', () => ({ supabase: supabaseMock }))
vi.mock('../admin/auth', () => ({ verifyAdminAccess: verifyAdminAccessMock }))

import {
  MAX_HERO_VIDEO_SIZE,
  saveHeroMedia,
  uploadHeroVideo,
  validateHeroVideoUploadSignature,
  validateHeroVideoFile,
  validateHeroVideoMetadata,
  verifyExistingHeroVideo,
} from '../admin/data/heroMediaService'

describe('hero media service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('rejects unsupported and oversized video files before requesting admin access', async () => {
    expect(() => validateHeroVideoFile({ type: 'video/webm', name: 'hero.webm', size: 10 }))
      .toThrow('Unsupported video')
    expect(() => validateHeroVideoFile({ type: 'video/mp4', name: 'hero.mp4', size: MAX_HERO_VIDEO_SIZE + 1 }))
      .toThrow('100 MB')
    await expect(uploadHeroVideo({ type: 'video/webm', name: 'hero.webm', size: 10 }))
      .rejects.toThrow('Unsupported video')
    expect(verifyAdminAccessMock).not.toHaveBeenCalled()
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })

  it('rejects invalid duration and resolution metadata', () => {
    expect(() => validateHeroVideoMetadata({ duration: 31, width: 1280, height: 720 }))
      .toThrow('30 seconds')
    expect(() => validateHeroVideoMetadata({ duration: 10, width: 2560, height: 1440 }))
      .toThrow('resolution')
    expect(() => validateHeroVideoMetadata({ duration: 10, width: 640, height: 360 })).not.toThrow()
  })

  it('accepts only signed parameters consistent with the detected Cloudinary folder mode', () => {
    const uuid = '11111111-2222-4333-8444-555555555555'
    expect(() => validateHeroVideoUploadSignature({
      cloud_name: 'tramper',
      api_key: 'public-key',
      signature: 'signature',
      expected_public_id: `hero-${uuid}`,
      upload_parameters: {
        asset_folder: 'tramper/hero-media',
        overwrite: 'false',
        public_id: `hero-${uuid}`,
        timestamp: '123',
        upload_preset: 'tramper_hero_video',
      },
    })).not.toThrow()

    expect(() => validateHeroVideoUploadSignature({
      cloud_name: 'tramper',
      api_key: 'public-key',
      signature: 'signature',
      expected_public_id: `tramper/hero-media/hero-${uuid}`,
      upload_parameters: {
        overwrite: 'false',
        public_id: `tramper/hero-media/hero-${uuid}`,
        timestamp: '123',
        upload_preset: 'tramper_hero_video',
      },
    })).not.toThrow()

    expect(() => validateHeroVideoUploadSignature({
      cloud_name: 'tramper',
      api_key: 'public-key',
      signature: 'signature',
      expected_public_id: `tramper/hero-media/hero-${uuid}`,
      upload_parameters: {
        asset_folder: 'tramper/hero-media',
        overwrite: 'false',
        public_id: `tramper/hero-media/hero-${uuid}`,
        timestamp: '123',
        upload_preset: 'tramper_hero_video',
      },
    })).toThrow('unexpected upload parameters')
  })

  it('does not publish hero media unless administrator membership is verified', async () => {
    verifyAdminAccessMock.mockResolvedValue({
      status: 'unauthorized',
      message: 'This account is not authorized.',
    })

    await expect(saveHeroMedia({
      media_type: 'video',
      video_cloudinary_public_id: 'hero-id',
      video_secure_url: 'https://res.cloudinary.com/example/video/upload/hero.mp4',
      poster_cloudinary_public_id: 'poster-id',
      poster_secure_url: 'https://res.cloudinary.com/example/image/upload/poster.jpg',
      mobile_video_enabled: true,
      is_published: true,
    })).rejects.toThrow('not authorized')
    expect(supabaseMock.from).not.toHaveBeenCalled()
  })

  it('retries verification for an existing public ID without uploading or deleting assets', async () => {
    const video = {
      public_id: 'tramper/hero-media/hero-11111111-2222-4333-8444-555555555555',
      secure_url: 'https://res.cloudinary.com/tramper/video/upload/hero.mp4',
      duration: 12.5,
      width: 1280,
      height: 720,
      bytes: 2048,
    }
    verifyAdminAccessMock.mockResolvedValue({ status: 'authorized', user: { id: 'admin-id' } })
    supabaseMock.functions.invoke.mockResolvedValue({ data: video, error: null })

    await expect(verifyExistingHeroVideo(`  ${video.public_id}  `)).resolves.toEqual(video)
    expect(supabaseMock.functions.invoke).toHaveBeenCalledWith('cloudinary-sign-video', {
      body: { action: 'verify', public_id: video.public_id },
    })
    expect(supabaseMock.functions.invoke).toHaveBeenCalledTimes(1)
  })

  it('shows the Edge Function response message when retry verification fails', async () => {
    verifyAdminAccessMock.mockResolvedValue({ status: 'authorized', user: { id: 'admin-id' } })
    supabaseMock.functions.invoke.mockResolvedValue({
      data: null,
      error: {
        message: 'Edge Function returned a non-2xx status code',
        context: new Response(JSON.stringify({ error: 'Video failed server-side validation.' }), { status: 422 }),
      },
    })

    await expect(verifyExistingHeroVideo('hero-existing-id'))
      .rejects.toThrow('Video failed server-side validation.')
    expect(supabaseMock.functions.invoke).toHaveBeenCalledTimes(1)
  })

  it('does not request verification for an unauthorized user', async () => {
    verifyAdminAccessMock.mockResolvedValue({
      status: 'unauthorized',
      message: 'This account is not authorized.',
    })

    await expect(verifyExistingHeroVideo('hero-existing-id'))
      .rejects.toThrow('not authorized')
    expect(supabaseMock.functions.invoke).not.toHaveBeenCalled()
  })
})
