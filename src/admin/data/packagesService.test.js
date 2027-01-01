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
    const packageQuery = {
      select: vi.fn(() => packageQuery),
      order: vi.fn(() => packageQuery),
      then: (resolve, reject) => Promise.resolve({ data: records, error: null }).then(resolve, reject),
    }
    const select = packageQuery.select
    const order = packageQuery.order
    const imageOrder = vi.fn().mockResolvedValue({ data: [], error: null })
    const imageIn = vi.fn(() => ({ order: imageOrder }))
    const imageSelect = vi.fn(() => ({ in: imageIn }))
    supabaseMock.from.mockImplementation((table) => table === 'packages'
      ? packageQuery
      : { select: imageSelect })

    await expect(fetchPackages()).resolves.toEqual([{
      ...records[0],
      batches: [],
      destinations: [],
      destination_ids: [],
    }])
    expect(supabaseMock.from).toHaveBeenCalledWith('packages')
    expect(supabaseMock.from).toHaveBeenCalledWith('package_images')
    expect(select.mock.calls[0][0]).toContain('destination:destinations!packages_destination_id_fkey(')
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
    const imageIn = vi.fn(() => ({ order: imageOrder }))
    const imageSelect = vi.fn(() => ({ eq: imageEq, in: imageIn }))
    const hotelRows = [{ id: 'hotel-id', sort_order: 0, name: 'Sea View Resort' }]
    const hotelOrder = vi.fn().mockResolvedValue({ data: hotelRows, error: null })
    const hotelEq = vi.fn(() => ({ order: hotelOrder }))
    const hotelSelect = vi.fn(() => ({ eq: hotelEq }))
    supabaseMock.from.mockImplementation((table) => {
      if (table === 'packages') return { select: packageSelect }
      if (table === 'itinerary_days') return { select: daySelect }
      if (table === 'package_hotels') return { select: hotelSelect }
      return { select: imageSelect }
    })

    await expect(fetchPackageWithItinerary(packageRow.id)).resolves.toEqual({
      package: { ...packageRow, destinations: [], destination_ids: [] },
      itinerary: days,
      hotels: hotelRows,
      batches: [],
      images: [],
      coverImage: null,
      galleryImages: [],
    })
    expect(packageEq).toHaveBeenCalledWith('id', packageRow.id)
    expect(dayEq).toHaveBeenCalledWith('package_id', packageRow.id)
    expect(dayOrder).toHaveBeenCalledWith('day_number', { ascending: true })
    expect(daySelect).toHaveBeenCalledWith('id, package_id, day_number, title, description, overnight_location, image_url, highlights, stay, meals')
    expect(imageEq).toHaveBeenCalledWith('package_id', packageRow.id)
    expect(hotelSelect).toHaveBeenCalledWith('id, package_id, sort_order, image_url, nights, city, name, is_or_similar, day_label, meals, category, map_url')
    expect(hotelEq).toHaveBeenCalledWith('package_id', packageRow.id)
    expect(hotelOrder).toHaveBeenCalledWith('sort_order', { ascending: true })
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
      price: '',
      train_timings: [
        {
          train_no: '12951',
          train_name: 'Mumbai Rajdhani',
          from: 'Mumbai Central',
          to: 'New Delhi',
          departure: '17:00',
          arrival: '08:35',
          day: 'Day 1',
        },
        { train_no: '', train_name: '', from: '', to: '', departure: '', arrival: '', day: '' },
      ],
      hotels: [{
        image_url: 'https://cdn.test/hotel-room.jpg',
        nights: '3 nights',
        city: 'Goa',
        name: 'Sea View Resort',
        is_or_similar: true,
        day_label: 'Day 2 to 4',
        meals: 'Breakfast',
        category: '4-star',
        map_url: 'https://maps.google.com/?q=sea-view',
      }],
    }, [
      {
        title: 'Arrival',
        description: 'Arrive in Srinagar.',
        image_url: 'https://cdn.test/day-one.jpg',
        highlights: 'Dal Lake\nOld city',
        stay: 'Houseboat',
        meals: 'Dinner',
      },
      { title: 'Gulmarg', description: 'Travel to Gulmarg.' },
    ])).resolves.toEqual({
      ...saved,
      package: { ...saved.package, destination_ids: ['destination-uuid'] },
    })

    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_with_departures', expect.objectContaining({
      p_package_id: null,
      p_destination_id: 'destination-uuid',
      p_slug: 'kashmir-slowly',
      p_status: 'draft',
      p_is_featured: true,
      p_price: null,
      p_departure_type: 'flexible',
      p_batches: [],
      p_expected_updated_at: null,
      p_itinerary: [
        { day_number: 1, title: 'Arrival', description: 'Arrive in Srinagar.', overnight_location: null },
        { day_number: 2, title: 'Gulmarg', description: 'Travel to Gulmarg.', overnight_location: null },
      ],
    }))
    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_itinerary_details', {
      p_package_id: 'new-package-id',
      p_itinerary: [
        {
          day_number: 1,
          image_url: 'https://cdn.test/day-one.jpg',
          highlights: 'Dal Lake\nOld city',
          stay: 'Houseboat',
          meals: 'Dinner',
        },
        { day_number: 2, image_url: null, highlights: null, stay: null, meals: null },
      ],
    })
    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_hotels', {
      p_package_id: 'new-package-id',
      p_hotels: [{
        sort_order: 0,
        image_url: 'https://cdn.test/hotel-room.jpg',
        nights: '3 nights',
        city: 'Goa',
        name: 'Sea View Resort',
        is_or_similar: true,
        day_label: 'Day 2 to 4',
        meals: 'Breakfast',
        category: '4-star',
        map_url: 'https://maps.google.com/?q=sea-view',
      }],
    })
    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_train_timings', {
      p_package_id: 'new-package-id',
      p_train_timings: [{
        train_no: '12951',
        train_name: 'Mumbai Rajdhani',
        from: 'Mumbai Central',
        to: 'New Delhi',
        departure: '17:00',
        arrival: '08:35',
        day: 'Day 1',
      }],
    })
  })

  it('omits incomplete draft batches from the database payload while preserving them in the editor', async () => {
    supabaseMock.rpc.mockResolvedValue({
      data: { package: { id: 'draft-id' }, itinerary: [], batches: [] },
      error: null,
    })

    await savePackageWithItinerary(null, {
      name: 'Draft journey',
      slug: 'draft-journey',
      destination_id: 'destination-uuid',
      duration_days: 2,
      status: 'draft',
      batches: [{ departure_date: '2099-05-10', return_date: '' }],
    }, [])

    expect(supabaseMock.rpc).toHaveBeenCalledWith(
      'save_admin_package_with_departures',
      expect.objectContaining({ p_batches: [] }),
    )
  })

  it('saves fixed departures with stable ids and requires a priced upcoming batch for publishing', async () => {
    const saved = { package: { id: 'existing-package', updated_at: '2026-12-18T00:00:00.000Z' }, itinerary: [], batches: [] }
    supabaseMock.rpc.mockResolvedValue({ data: saved, error: null })
    const batch = {
      id: 'e72f03a8-57ba-4db4-b127-02ef066c5936',
      departure_date: '2027-05-10',
      return_date: '2027-05-20',
      price_override: '',
    }

    await expect(savePackageWithItinerary('existing-package', {
      name: 'Yatra',
      slug: 'yatra',
      destination_id: 'destination-uuid',
      duration_days: 11,
      status: 'published',
      departure_type: 'fixed',
      price: 25000,
      batches: [batch],
    }, [{ title: 'Day one', description: 'Travel' }], '2026-12-17T00:00:00.000Z')).resolves.toEqual({
      ...saved,
      package: { ...saved.package, destination_ids: ['destination-uuid'] },
    })

    expect(supabaseMock.rpc).toHaveBeenCalledWith('save_admin_package_with_departures', expect.objectContaining({
      p_expected_updated_at: '2026-12-17T00:00:00.000Z',
      p_departure_type: 'fixed',
      p_batches: [{
        id: batch.id,
        departure_date: batch.departure_date,
        return_date: batch.return_date,
        price_override: null,
      }],
    }))
    await expect(savePackageWithItinerary('existing-package', {
      name: 'Yatra',
      slug: 'yatra',
      destination_id: 'destination-uuid',
      duration_days: 11,
      status: 'published',
      departure_type: 'fixed',
      price: null,
      batches: [batch],
    }, [{ title: 'Day one', description: 'Travel' }])).rejects.toThrow(/price override/i)
  })

  it('updates package status by UUID and rejects unsupported states', async () => {
    const row = { id: 'package-id', status: 'archived' }
    const updatedAt = '2026-12-19T00:00:00.000Z'
    supabaseMock.rpc.mockResolvedValue({ data: { package: row }, error: null })

    await expect(setPackageStatus(row.id, 'archived', updatedAt)).resolves.toEqual(row)
    expect(supabaseMock.rpc).toHaveBeenCalledWith('set_admin_package_status', {
      p_package_id: row.id,
      p_status: 'archived',
      p_expected_updated_at: updatedAt,
    })
    await expect(setPackageStatus(row.id, 'deleted')).rejects.toThrow('Select a valid package status.')
    await expect(setPackageStatus(row.id, 'archived')).rejects.toThrow('Reload the package')
  })

  it('slugifies names and maps database errors to actionable messages', () => {
    expect(slugifyPackage('Café Kashmir!')).toBe('cafe-kashmir')
    expect(packageErrorMessage({ code: '23505' })).toContain('different slug')
    expect(packageErrorMessage({ code: '23505', message: 'Itinerary day numbers must be unique' })).toContain('day numbers')
    expect(packageErrorMessage({ code: '42501', message: 'permission denied' })).toContain('permission denied')
    expect(packageErrorMessage({ code: 'PGRST202' })).toContain('SQL migration')
    expect(packageErrorMessage({
      code: 'PGRST202',
      message: 'Could not find function save_admin_package_itinerary_details',
    })).toContain('day-wise itinerary SQL migration')
  })
})
