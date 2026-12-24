import { describe, expect, it } from 'vitest'
import { optimizeCloudinaryUrl, optimizeCloudinaryVideoUrl } from './cloudinary'

describe('optimizeCloudinaryUrl', () => {
  it('adds automatic format, quality, and width transformations to Cloudinary image URLs', () => {
    expect(optimizeCloudinaryUrl('https://res.cloudinary.com/tramper/image/upload/v123/gallery.jpg', 800))
      .toBe('https://res.cloudinary.com/tramper/image/upload/f_auto,q_auto,w_800/v123/gallery.jpg')
  })

  it('leaves non-Cloudinary, non-image, and already transformed URLs unchanged', () => {
    const externalUrl = 'https://images.example.com/photo.jpg'
    const videoUrl = 'https://res.cloudinary.com/tramper/video/upload/hero.mp4'
    const transformedUrl = 'https://res.cloudinary.com/tramper/image/upload/f_auto,q_auto,w_800/gallery.jpg'

    expect(optimizeCloudinaryUrl(externalUrl)).toBe(externalUrl)
    expect(optimizeCloudinaryUrl(videoUrl)).toBe(videoUrl)
    expect(optimizeCloudinaryUrl(transformedUrl)).toBe(transformedUrl)
  })
})

describe('optimizeCloudinaryVideoUrl', () => {
  it('adds eco quality, width, and automatic video codec transformations', () => {
    expect(optimizeCloudinaryVideoUrl('https://res.cloudinary.com/tramper/video/upload/v123/hero.mp4'))
      .toBe('https://res.cloudinary.com/tramper/video/upload/q_auto:eco,w_1280,vc_auto/v123/hero.mp4')
  })

  it('uses a supplied width and leaves non-Cloudinary or already transformed URLs unchanged', () => {
    const externalUrl = 'https://videos.example.com/hero.mp4'
    const transformedUrl = 'https://res.cloudinary.com/tramper/video/upload/q_auto:eco,w_640,vc_auto/hero.mp4'

    expect(optimizeCloudinaryVideoUrl('https://res.cloudinary.com/tramper/video/upload/hero.mp4', 640))
      .toBe('https://res.cloudinary.com/tramper/video/upload/q_auto:eco,w_640,vc_auto/hero.mp4')
    expect(optimizeCloudinaryVideoUrl(externalUrl)).toBe(externalUrl)
    expect(optimizeCloudinaryVideoUrl(transformedUrl)).toBe(transformedUrl)
  })
})
