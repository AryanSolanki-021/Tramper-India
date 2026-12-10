import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}))

vi.mock('../../lib/supabase', () => ({ supabase: supabaseMock }))

import {
  fetchPackages,
  fetchPackageWithItinerary,
  packageErrorMessage,
  savePackageWithItinerary,
  setPackageStatus,
  slugifyPackage,
} from './packagesService'

describe('packages service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('fetches all package statuses with their destination and newest-first ordering', async () => {
    const records = [{ id: 'package-id', status: 'archived', destination: { name: 'Ladakh' } }]
    const order = vi.fn().mockResolvedValue({ data: records, error: null })
    const select = vi.fn(() => ({ order }))
    const imageOrder = vi.fn().mockResolvedValue({ data: [], error: null })
    const imageIn = vi.fn(() => ({ order: imageOrder }))
    const imageSelect = vi.fn(() => ({ in: imageIn }))
    supabaseMock.from.mockImplementation((table) => table === 'packages'
      ? { select }
      : { select: imageSelect })

    await expect(fetchPackages()).resolves.toEqual(records)
    expect(supabaseMock.from).toHaveBeenCalledWith('packages')
    expect(supabaseMock.from).toHaveBeenCalledWith('package_images')
    expect(select.mock.calls[0][0]).toContain('destination:destinations(')
    expect(order).toHaveBeenCalledWith('created_at', { ascending: false })
    expect(imageIn).toHaveBeenCalledWith('package_id', ['package-id'])
  })

  it('loads one package and its ordered itinerary by UUID', async () => {
    const packageRow = { id: 'package-id', name: 'Ladakh' }
    const days = [{ id: 'day-id', day_number: 1 }]
    const packageSingle = vi.fn().mockResolvedValue({ data: packageRow, error: null })
    const packageEq = vi.fn(() => ({ single: packageSingle }))
    const packageSelect = vi.fn(() => ({ eq: packageEq }))
    const dayOrder = vi.fn().mockResolvedValue({ data: days, error: null })
    const dayEq = vi.fn(() => ({ order: dayOrder }))
    const daySelect = vi.fn(() => ({ eq: dayEq }))
    const imageOrder = vi.fn().mockResolvedValue({ data: [], error: null })
    const imageEq = vi.fn(() => ({ order: imageOrder }))
    const imageSelect = vi.fn(() => ({ eq: imageEq }))
    supabaseMock.from.mockImplementation((table) => {
      if (table === 'packages') return { select: packageSelect }
      if (table === 'itinerary_days') return { select: daySelect }
      return { select: imageSelect }
    })

    await expect(fetchPackageWithItinerary(packageRow.id)).resolves.toEqual({
      package: packageRow,
      itinerary: days,
      images: [],
      coverImage: null,
      galleryImages: [],
    })
    expect(packageEq).toHaveBeenCalledWith('id', packageRow.id)
    expect(dayEq).toHaveBeenCalledWith('package_id', packageRow.id)
    expect(dayOrder).toHaveBeenCalledWith('day_number', { ascending: true })
    expect(imageEq).toHaveBeenCalledWith('package_id', packageRow.id)
  })

  it('saves a package and itinerary together through the transactional RPC', async () => {
    const saved = { package: { id: 'new-package-id' }, itinerary: [] }
    supabaseMock.rpc.mockResolvedValue({ data: saved, error: null })

    await expect(savePackageWithItinerary(null, {
      name: 'Kashmir, Slowly',
      slug: 'Kashmir Slowly',
      destination_id: 'destination-uuid',
      duration_days: 2,
      status: 'draft',
      inclusions: ['Stay'],
      is_featured: true,
    }, [
      { title: 'Arrival', description: 'Arrive in Srinagar.' },
      { title: 'Gulmarg', description: 'Travel to Gulmarg.' },
    ])).resolves.toEqual(saved)

    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_with_itinerary', expect.objectContaining({
      p_package_id: null,
      p_destination_id: 'destination-uuid',
      p_slug: 'kashmir-slowly',
      p_status: 'draft',
      p_is_featured: true,
      p_itinerary: [
        { day_number: 1, title: 'Arrival', description: 'Arrive in Srinagar.', overnight_location: null },
        { day_number: 2, title: 'Gulmarg', description: 'Travel to Gulmarg.', overnight_location: null },
      ],
    }))
  })

  it('updates package status by UUID and rejects unsupported states', async () => {
    const row = { id: 'package-id', status: 'archived' }
    const single = vi.fn().mockResolvedValue({ data: row, error: null })
    const select = vi.fn(() => ({ single }))
    const eq = vi.fn(() => ({ select }))
    const update = vi.fn(() => ({ eq }))
    supabaseMock.from.mockReturnValue({ update })

    await expect(setPackageStatus(row.id, 'archived')).resolves.toEqual(row)
    expect(eq).toHaveBeenCalledWith('id', row.id)
    await expect(setPackageStatus(row.id, 'deleted')).rejects.toThrow('Select a valid package status.')
  })

  it('slugifies names and maps database errors to actionable messages', () => {
    expect(slugifyPackage('Café Kashmir!')).toBe('cafe-kashmir')
    expect(packageErrorMessage({ code: '23505' })).toContain('different slug')
    expect(packageErrorMessage({ code: '23505', message: 'Itinerary day numbers must be unique' })).toContain('day numbers')
    expect(packageErrorMessage({ code: '42501', message: 'permission denied' })).toContain('permission denied')
    expect(packageErrorMessage({ code: 'PGRST202' })).toContain('SQL migration')
  })
})
