import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: { from: vi.fn() },
}))

vi.mock('../lib/supabase', () => ({ supabase: supabaseMock }))

import {
  getPackageBySlug,
  getPublishedDestinations,
  getPublishedPackages,
} from './publicTravelService'

function createQuery(result) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    in: vi.fn(() => query),
    order: vi.fn(() => query),
    maybeSingle: vi.fn(() => Promise.resolve(result)),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  }
  return query
}

describe('public travel service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('only loads published packages with published destinations and maps authoritative Cloudinary images', async () => {
    const packageRow = {
      id: 'package-uuid',
      name: 'Ladakh Escape',
      slug: 'ladakh-escape',
      destination_id: 'destination-uuid',
      description: 'A mountain journey.',
      short_description: 'Explore Ladakh.',
      category: 'Adventure',
      price: 25000,
      price_basis: 'Per person',
      duration_days: 5,
      duration_nights: 4,
      inclusions: ['Stay'],
      exclusions: ['Flights'],
      status: 'published',
      is_featured: true,
      cover_image_url: 'https://legacy.test/old-cover.jpg',
      gallery_image_urls: ['https://legacy.test/old-gallery.jpg'],
      destination: {
        id: 'destination-uuid',
        name: 'Ladakh',
        slug: 'ladakh',
        is_published: true,
      },
    }
    const packageQuery = createQuery({ data: [packageRow], error: null })
    const imageQuery = createQuery({
      data: [
        {
          package_id: 'package-uuid',
          cloudinary_public_id: 'cover-id',
          secure_url: 'https://res.cloudinary.com/tramper/cover.jpg',
          alt_text: 'Ladakh cover',
          image_type: 'cover',
          sort_order: 0,
        },
        {
          package_id: 'package-uuid',
          cloudinary_public_id: 'gallery-id',
          secure_url: 'https://res.cloudinary.com/tramper/gallery.jpg',
          alt_text: 'Mountain view',
          image_type: 'gallery',
          sort_order: 0,
        },
      ],
      error: null,
    })
    supabaseMock.from.mockImplementation((table) => table === 'packages' ? packageQuery : imageQuery)

    await expect(getPublishedPackages()).resolves.toEqual([
      expect.objectContaining({
        id: 'package-uuid',
        name: 'Ladakh Escape',
        destination: 'Ladakh',
        destinationSlug: 'ladakh',
        startingPrice: '₹25,000',
        durationDays: 5,
        featured: true,
        published: true,
        image: 'https://res.cloudinary.com/tramper/cover.jpg',
        galleryImages: [
          expect.objectContaining({ secure_url: 'https://res.cloudinary.com/tramper/gallery.jpg' }),
          expect.objectContaining({ secure_url: 'https://legacy.test/old-gallery.jpg', legacy: true }),
        ],
      }),
    ])
    expect(packageQuery.eq).toHaveBeenCalledWith('status', 'published')
    expect(packageQuery.eq).toHaveBeenCalledWith('destination.is_published', true)
    expect(imageQuery.in).toHaveBeenCalledWith('package_id', ['package-uuid'])
  })

  it('preserves legacy cover and gallery URLs when persisted package images also exist', async () => {
    const packageRow = {
      id: 'package-uuid',
      name: 'Legacy package',
      slug: 'legacy-package',
      destination_id: 'destination-uuid',
      status: 'published',
      is_featured: false,
      cover_image_url: 'https://legacy.test/cover.jpg',
      gallery_image_urls: ['https://legacy.test/gallery.jpg'],
      destination: { id: 'destination-uuid', name: 'Goa', slug: 'goa', is_published: true },
    }
    const packageQuery = createQuery({ data: [packageRow], error: null })
    const imageQuery = createQuery({
      data: [{
        package_id: 'package-uuid',
        cloudinary_public_id: 'gallery-id',
        secure_url: 'https://cdn.test/current-gallery.jpg',
        alt_text: 'Current gallery image',
        image_type: 'gallery',
        sort_order: 0,
      }],
      error: null,
    })
    supabaseMock.from.mockImplementation((table) => table === 'packages' ? packageQuery : imageQuery)

    const [item] = await getPublishedPackages()
    expect(item.image).toBe('https://legacy.test/cover.jpg')
    expect(item.galleryImages).toEqual([
      expect.objectContaining({
        secure_url: 'https://cdn.test/current-gallery.jpg',
      }),
      expect.objectContaining({
        secure_url: 'https://legacy.test/gallery.jpg',
        legacy: true,
      }),
    ])
  })

  it('maps empty package prices to null and displays Call for price', async () => {
    const packageRow = {
      id: 'unpriced-package',
      name: 'Unpriced journey',
      slug: 'unpriced-journey',
      destination_id: 'destination-uuid',
      price: '',
      status: 'published',
      is_featured: false,
      destination: { id: 'destination-uuid', name: 'Goa', slug: 'goa', is_published: true },
    }
    const packageQuery = createQuery({ data: [packageRow], error: null })
    const imageQuery = createQuery({ data: [], error: null })
    supabaseMock.from.mockImplementation((table) => table === 'packages' ? packageQuery : imageQuery)

    const [item] = await getPublishedPackages()
    expect(item.price).toBeNull()
    expect(item.startingPrice).toBe('Call for price')
  })

  it('uses eligible fixed-batch prices for public starting prices and hides expired batches', async () => {
    const packageRow = {
      id: 'fixed-package',
      name: 'Yatra',
      slug: 'yatra',
      destination_id: 'destination-uuid',
      price: 25000,
      price_basis: 'Per person',
      departure_type: 'fixed',
      status: 'published',
      is_featured: false,
      destination: { id: 'destination-uuid', name: 'Uttarakhand', slug: 'uttarakhand', is_published: true },
    }
    const packageQuery = createQuery({ data: [packageRow], error: null })
    const imageQuery = createQuery({ data: [], error: null })
    const batchQuery = createQuery({
      data: [
        { id: 'old', package_id: packageRow.id, departure_date: '2020-01-01', return_date: '2020-01-02', price_override: 10000 },
        { id: 'upcoming', package_id: packageRow.id, departure_date: '2099-05-10', return_date: '2099-05-20', price_override: 24000 },
        { id: 'fallback', package_id: packageRow.id, departure_date: '2099-06-10', return_date: '2099-06-20', price_override: null },
      ],
      error: null,
    })
    supabaseMock.from.mockImplementation((table) => {
      if (table === 'packages') return packageQuery
      if (table === 'package_batches') return batchQuery
      return imageQuery
    })

    const [item] = await getPublishedPackages()
    expect(item.departureType).toBe('fixed')
    expect(item.startingPrice).toBe('₹24,000')
    expect(item.nearestDepartureDate).toBe('2099-05-10')
    expect(item.upcomingDepartures.map((batch) => batch.id)).toEqual(['upcoming', 'fallback'])
    expect(batchQuery.in).toHaveBeenCalledWith('package_id', [packageRow.id])
  })

  it('loads notes, pricing terms, and multiline list entries without querying departure data', async () => {
    const packageRow = {
      id: 'package-uuid',
      name: 'Char Dham Yatra',
      slug: 'char-dham-yatra-2027',
      destination_id: 'destination-uuid',
      inclusions: ['Hotel stay.\nBreakfast each day.'],
      exclusions: ['Flights. Airport taxes.'],
      notes: ['Carry valid photo identification.\nPack for changing weather.'],
      pricing_terms: 'Prices are subject to confirmation.\nPayment terms apply.',
      train_timings: [{
        train_no: '12951',
        train_name: 'Mumbai Rajdhani',
        from: 'Mumbai Central',
        to: 'New Delhi',
        departure: '17:00',
        arrival: '08:35',
        day: 'Day 1',
      }],
      train_timings_text: 'Legacy train timing note.',
      status: 'published',
      is_featured: false,
      destination: { id: 'destination-uuid', name: 'Uttarakhand', slug: 'uttarakhand', is_published: true },
    }
    const packageQuery = createQuery({ data: packageRow, error: null })
    const imageQuery = createQuery({ data: [], error: null })
    const itineraryQuery = createQuery({
      data: [{
        id: 'day-one',
        day_number: 1,
        title: 'Arrival',
        description: 'Arrive in Srinagar.',
        overnight_location: 'Srinagar',
        image_url: 'https://cdn.test/day-one.jpg',
        highlights: 'Dal Lake\nOld city; Local market',
        stay: 'Houseboat',
        meals: 'Dinner',
      }],
      error: null,
    })
    const hotelQuery = createQuery({
      data: [{
        id: 'hotel-one',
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
      error: null,
    })
    supabaseMock.from.mockImplementation((table) => {
      if (table === 'packages') return packageQuery
      if (table === 'package_images') return imageQuery
      if (table === 'package_hotels') return hotelQuery
      return itineraryQuery
    })

    const item = await getPackageBySlug(packageRow.slug)
    expect(item).toEqual(expect.objectContaining({
      inclusions: ['Hotel stay.', 'Breakfast each day.'],
      exclusions: ['Flights. Airport taxes.'],
      notes: ['Carry valid photo identification.', 'Pack for changing weather.'],
      pricingTerms: packageRow.pricing_terms,
      itinerary: [{
        id: 'day-one',
        dayNumber: 1,
        title: 'Arrival',
        description: 'Arrive in Srinagar.',
        overnightLocation: 'Srinagar',
        imageUrl: 'https://cdn.test/day-one.jpg',
        highlights: 'Dal Lake\nOld city; Local market',
        stay: 'Houseboat',
        meals: 'Dinner',
      }],
      hotels: [{
        id: 'hotel-one',
        sortOrder: 0,
        imageUrl: 'https://cdn.test/hotel-room.jpg',
        nights: '3 nights',
        city: 'Goa',
        name: 'Sea View Resort',
        isOrSimilar: true,
        dayLabel: 'Day 2 to 4',
        meals: 'Breakfast',
        category: '4-star',
        mapUrl: 'https://maps.google.com/?q=sea-view',
      }],
      trainTimings: [{
        trainNo: '12951',
        trainName: 'Mumbai Rajdhani',
        from: 'Mumbai Central',
        to: 'New Delhi',
        departure: '17:00',
        arrival: '08:35',
        day: 'Day 1',
      }],
      legacyTrainTimings: 'Legacy train timing note.',
    }))
    expect(hotelQuery.select).toHaveBeenCalledWith('id, package_id, sort_order, image_url, nights, city, name, is_or_similar, day_label, meals, category, map_url')
    expect(hotelQuery.order).toHaveBeenCalledWith('sort_order', { ascending: true })
    expect(item).not.toHaveProperty('departures')
    expect(supabaseMock.from).not.toHaveBeenCalledWith('package_departures')
  })

  it('filters destinations by publication and returns no data for a hidden package slug', async () => {
    const destinationQuery = createQuery({
      data: [{ id: 'destination-uuid', name: 'Goa', slug: 'goa', is_published: true }],
      error: null,
    })
    const packageQuery = createQuery({ data: null, error: null })
    supabaseMock.from.mockImplementation((table) => table === 'destinations' ? destinationQuery : packageQuery)

    await expect(getPublishedDestinations()).resolves.toEqual([
      expect.objectContaining({ id: 'destination-uuid', slug: 'goa', published: true }),
    ])
    expect(destinationQuery.eq).toHaveBeenCalledWith('is_published', true)

    await expect(getPackageBySlug('draft-slug')).resolves.toBeNull()
    expect(packageQuery.eq).toHaveBeenCalledWith('status', 'published')
    expect(packageQuery.eq).toHaveBeenCalledWith('destination.is_published', true)
    expect(packageQuery.eq).toHaveBeenCalledWith('slug', 'draft-slug')
  })
})
