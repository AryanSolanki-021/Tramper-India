import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({ supabaseMock: { from: vi.fn() } }))

vi.mock('../lib/supabase', () => ({ supabase: supabaseMock }))

import { fetchPublicGalleryImages, PUBLIC_GALLERY_COLUMNS } from './publicGalleryService'

describe('public Gallery service', () => {
  beforeEach(() => vi.resetAllMocks())

  it('selects only public columns and requests published records in display order', async () => {
    const records = [{ id: 'public-image', is_published: true, sort_order: 1 }]
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      then(resolve) { return Promise.resolve({ data: records, error: null }).then(resolve) },
    }
    supabaseMock.from.mockReturnValue(query)

    await expect(fetchPublicGalleryImages()).resolves.toBe(records)
    expect(supabaseMock.from).toHaveBeenCalledWith('gallery_images')
    expect(query.select).toHaveBeenCalledWith(PUBLIC_GALLERY_COLUMNS)
    expect(PUBLIC_GALLERY_COLUMNS).not.toContain('cloudinary_asset_id')
    expect(PUBLIC_GALLERY_COLUMNS).not.toContain('updated_by')
    expect(query.eq).toHaveBeenCalledWith('is_published', true)
    expect(query.order).toHaveBeenNthCalledWith(1, 'sort_order', { ascending: true })
    expect(query.order).toHaveBeenNthCalledWith(2, 'created_at', { ascending: false })
  })
})
