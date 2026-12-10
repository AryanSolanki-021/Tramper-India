import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: {
    from: vi.fn(),
  },
}))

vi.mock('../../lib/supabase', () => ({ supabase: supabaseMock }))

import {
  createDestination,
  deleteDestination,
  destinationErrorMessage,
  fetchDestinations,
  updateDestination,
} from './destinationsService'

describe('destinations service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('fetches all schema-supported fields in newest-first order', async () => {
    const records = [{ id: 'destination-id', name: 'Ladakh', is_published: false }]
    const order = vi.fn().mockResolvedValue({ data: records, error: null })
    const select = vi.fn(() => ({ order }))
    supabaseMock.from.mockReturnValue({ select })

    await expect(fetchDestinations()).resolves.toEqual(records)
    expect(supabaseMock.from).toHaveBeenCalledWith('destinations')
    expect(select).toHaveBeenCalledWith('id, name, slug, description, cover_image_url, is_published, created_at')
    expect(order).toHaveBeenCalledWith('created_at', { ascending: false })
  })

  it('inserts a new destination with optional fields normalized and unpublished by default', async () => {
    const created = { id: 'destination-id', name: 'Ladakh', slug: 'ladakh', is_published: false }
    const single = vi.fn().mockResolvedValue({ data: created, error: null })
    const selectResult = vi.fn(() => ({ single }))
    const insert = vi.fn(() => ({ select: selectResult }))
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const eq = vi.fn(() => ({ maybeSingle }))
    const select = vi.fn(() => ({ eq }))
    supabaseMock.from.mockImplementation((table) => table === 'destinations'
      ? { select, insert }
      : null)

    await expect(createDestination({ name: ' Ladakh ', slug: 'ladakh' })).resolves.toEqual(created)
    expect(insert).toHaveBeenCalledWith({
      name: 'Ladakh',
      slug: 'ladakh',
      description: null,
      cover_image_url: null,
      is_published: false,
    })
  })

  it('rejects a duplicate slug before attempting an insert', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: { id: 'existing-id' }, error: null })
    const eq = vi.fn(() => ({ maybeSingle }))
    const select = vi.fn(() => ({ eq }))
    const insert = vi.fn()
    supabaseMock.from.mockReturnValue({ select, insert })

    await expect(createDestination({ name: 'Ladakh', slug: 'ladakh' })).rejects.toMatchObject({
      code: 'DESTINATION_SLUG_EXISTS',
    })
    expect(insert).not.toHaveBeenCalled()
  })

  it('updates by destination UUID and excludes the current record from slug checks', async () => {
    const destinationId = 'destination-uuid'
    const updated = { id: destinationId, name: 'Updated', slug: 'updated', is_published: true }
    const single = vi.fn().mockResolvedValue({ data: updated, error: null })
    const selectUpdate = vi.fn(() => ({ single }))
    const eqUpdate = vi.fn(() => ({ select: selectUpdate }))
    const update = vi.fn(() => ({ eq: eqUpdate }))
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    const neq = vi.fn(() => ({ maybeSingle }))
    const eqCheck = vi.fn(() => ({ neq }))
    const selectCheck = vi.fn(() => ({ eq: eqCheck }))
    supabaseMock.from.mockImplementation(() => ({ select: selectCheck, update }))

    await expect(updateDestination(destinationId, {
      name: 'Updated',
      slug: 'updated',
      is_published: true,
    })).resolves.toEqual(updated)
    expect(neq).toHaveBeenCalledWith('id', destinationId)
    expect(update).toHaveBeenCalledWith({
      name: 'Updated',
      slug: 'updated',
      description: null,
      cover_image_url: null,
      is_published: true,
    })
    expect(eqUpdate).toHaveBeenCalledWith('id', destinationId)
  })

  it('refuses deletion when a package references the destination', async () => {
    const eq = vi.fn().mockResolvedValue({ count: 1, error: null })
    const select = vi.fn(() => ({ eq }))
    const remove = vi.fn()
    supabaseMock.from.mockReturnValue({ select, delete: remove })

    await expect(deleteDestination('destination-id')).rejects.toMatchObject({
      code: 'DESTINATION_HAS_PACKAGES',
    })
    expect(supabaseMock.from).toHaveBeenCalledWith('packages')
    expect(remove).not.toHaveBeenCalled()
    expect(destinationErrorMessage({ code: '23503' })).toContain('Reassign or archive')
  })

  it('deletes an unreferenced destination by UUID', async () => {
    const removed = { id: 'destination-id' }
    const single = vi.fn().mockResolvedValue({ data: removed, error: null })
    const selectDelete = vi.fn(() => ({ single }))
    const eqDelete = vi.fn(() => ({ select: selectDelete }))
    const remove = vi.fn(() => ({ eq: eqDelete }))
    const eqPackage = vi.fn().mockResolvedValue({ count: 0, error: null })
    const selectPackage = vi.fn(() => ({ eq: eqPackage }))
    supabaseMock.from.mockImplementation((table) => table === 'packages'
      ? { select: selectPackage }
      : { delete: remove })

    await expect(deleteDestination(removed.id)).resolves.toEqual(removed)
    expect(eqPackage).toHaveBeenCalledWith('destination_id', removed.id)
    expect(eqDelete).toHaveBeenCalledWith('id', removed.id)
  })

  it('reports database permission failures without masking them', async () => {
    const error = { code: '42501', message: 'permission denied for table destinations' }
    expect(destinationErrorMessage(error)).toBe(`Supabase permission error: ${error.message}`)
  })

  it('propagates read permission errors from Supabase', async () => {
    const error = { code: '42501', message: 'permission denied for table destinations' }
    const order = vi.fn().mockResolvedValue({ data: null, error })
    const select = vi.fn(() => ({ order }))
    supabaseMock.from.mockReturnValue({ select })

    await expect(fetchDestinations()).rejects.toBe(error)
  })
})
