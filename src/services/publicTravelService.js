import { supabase } from '../lib/supabase'
import { parseTextEntries } from './packageDetails'
import {
  formatDeparturePrice,
  getEffectiveDeparturePrice,
  getUpcomingDepartureBatches,
} from './packageDepartures'

const DESTINATION_COLUMNS = 'id, name, slug, description, cover_image_url, is_published, created_at'
const BASE_PACKAGE_COLUMNS = [
  'id',
  'destination_id',
  'name',
  'slug',
  'description',
  'short_description',
  'category',
  'price',
  'price_basis',
  'duration_days',
  'duration_nights',
  'inclusions',
  'exclusions',
  'notes',
  'pricing_terms',
  'hotel_options',
  'train_timings',
  'train_timings_text',
  'sort_order',
  'featured_order',
  'is_trending',
  'itinerary_pdf_url',
  'cover_image_url',
  'gallery_image_urls',
  'status',
  'is_featured',
  'departure_type',
  'created_at',
  'updated_at',
  'destination:destinations!packages_destination_id_fkey!inner(id, name, slug, description, cover_image_url, is_published)',
]
const LEGACY_PACKAGE_COLUMNS = BASE_PACKAGE_COLUMNS.join(', ')
const PACKAGE_COLUMNS = [...BASE_PACKAGE_COLUMNS, 'route', 'starting_locations'].join(', ')

function isMissingRouteFieldsError(error) {
  return ['42703', 'PGRST204'].includes(error?.code)
    && /\b(route|starting_locations)\b/i.test(error?.message || '')
}
const PACKAGE_IMAGE_COLUMNS = 'package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order'
const ITINERARY_COLUMNS = 'id, package_id, day_number, title, description, overnight_location, image_url, highlights, stay, meals'
const PACKAGE_HOTEL_COLUMNS = 'id, package_id, sort_order, image_url, nights, city, name, is_or_similar, day_label, meals, category, map_url'

function relatedDestination(value) {
  return Array.isArray(value) ? value[0] || null : value || null
}

function isMissingPackageDestinationsError(error) {
  return ['PGRST205', '42P01'].includes(error?.code)
    && /package_destinations/i.test(error?.message || '')
}

function mergePackageDestinations(primaryDestination, destinationRows = []) {
  const byId = new Map()
  if (primaryDestination?.id && primaryDestination.is_published !== false) {
    byId.set(primaryDestination.id, {
      id: primaryDestination.id,
      name: primaryDestination.name || '',
      slug: primaryDestination.slug || '',
      description: primaryDestination.description || '',
    })
  }
  for (const row of destinationRows) {
    const dest = relatedDestination(row.destination)
    const destId = row.destination_id || dest?.id
    if (destId && dest?.is_published === true && !byId.has(destId)) {
      byId.set(destId, {
        id: destId,
        name: dest.name || '',
        slug: dest.slug || '',
        description: dest.description || '',
      })
    }
  }
  return [...byId.values()]
}

async function getPackageDestinationRows(packageIds) {
  if (!packageIds.length) return []
  const { data, error } = await supabase
    .from('package_destinations')
    .select('package_id, destination_id, destination:destinations(id, name, slug, description, cover_image_url, is_published)')
    .in('package_id', packageIds)
  if (error) {
    if (isMissingPackageDestinationsError(error)) return []
    throw new Error(`Unable to load package destinations: ${error.message}`)
  }
  return data || []
}

function normalizePrice(price) {
  if (price === null || price === undefined || (typeof price === 'string' && !price.trim())) return null
  const amount = Number(price)
  return Number.isFinite(amount) ? amount : null
}

function mapTrainTimings(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((timing) => timing && typeof timing === 'object' && !Array.isArray(timing))
    .map((timing) => ({
      trainNo: typeof timing.train_no === 'string' ? timing.train_no.trim() : '',
      trainName: typeof timing.train_name === 'string' ? timing.train_name.trim() : '',
      from: typeof timing.from === 'string' ? timing.from.trim() : '',
      to: typeof timing.to === 'string' ? timing.to.trim() : '',
      departure: typeof timing.departure === 'string' ? timing.departure.trim() : '',
      arrival: typeof timing.arrival === 'string' ? timing.arrival.trim() : '',
      day: typeof timing.day === 'string' ? timing.day.trim() : '',
    }))
    .filter((timing) => Object.values(timing).some(Boolean))
}

function formatPrice(price) {
  const amount = normalizePrice(price)
  if (amount === null) return 'Call for price'
  return `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

function mapPackageRecord(record, imageRows = [], itinerary = [], batchRows = [], destinationRows = [], hotelRows = []) {
  const destination = relatedDestination(record.destination)
  const destinations = mergePackageDestinations(destination, destinationRows)
  const coverImage = imageRows.find((image) => image.image_type === 'cover') || (
    record.cover_image_url
      ? {
          cloudinary_public_id: null,
          secure_url: record.cover_image_url,
          alt_text: `${record.name} cover`,
          image_type: 'cover',
          legacy: true,
        }
      : null
  )
  const galleryImages = imageRows.filter((image) => image.image_type === 'gallery')
  const persistedGalleryUrls = new Set(galleryImages.map((image) => image.secure_url))
  for (const [sort_order, secure_url] of (record.gallery_image_urls || []).entries()) {
    if (!persistedGalleryUrls.has(secure_url)) {
      galleryImages.push({
        cloudinary_public_id: null,
        secure_url,
        alt_text: `${record.name} gallery image ${sort_order + 1}`,
        image_type: 'gallery',
        sort_order,
        legacy: true,
      })
    }
  }
  galleryImages.sort((left, right) => left.sort_order - right.sort_order)

  const upcomingDepartures = getUpcomingDepartureBatches(batchRows)
  const price = normalizePrice(record.price)
  const priceCandidates = upcomingDepartures
    .map((batch) => getEffectiveDeparturePrice(batch, price))
    .filter((price) => price !== null && Number.isFinite(price))
  const fixedDeparture = record.departure_type === 'fixed'
  const startingPrice = fixedDeparture
    ? priceCandidates.length
      ? formatDeparturePrice(Math.min(...priceCandidates))
      : price === null ? 'Call for price' : 'Dates to be announced'
    : formatPrice(price)

  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    destination: destination?.name || '',
    destinationId: record.destination_id,
    destinationSlug: destination?.slug || '',
    destinationDescription: destination?.description || '',
    destinations,
    destinationIds: destinations.map((item) => item.id),
    destinationNames: destinations.map((item) => item.name),
    category: record.category || '',
    durationDays: record.duration_days ?? null,
    durationNights: record.duration_nights ?? null,
    startingPrice,
    price,
    priceBasis: record.price_basis || '',
    image: coverImage?.secure_url || null,
    coverImage,
    galleryImages,
    shortDescription: record.short_description || record.description || '',
    detailedDescription: record.description || record.short_description || '',
    inclusions: parseTextEntries(record.inclusions),
    exclusions: parseTextEntries(record.exclusions),
    notes: parseTextEntries(record.notes),
    pricingTerms: record.pricing_terms || '',
    hotelOptions: record.hotel_options || '',
    trainTimings: mapTrainTimings(record.train_timings),
    legacyTrainTimings: typeof record.train_timings_text === 'string' ? record.train_timings_text.trim() : '',
    route: record.route || '',
    startingLocations: record.starting_locations || '',
    sortOrder: record.sort_order ?? 0,
    featuredOrder: record.featured_order ?? 0,
    isTrending: record.is_trending === true,
    itineraryPdfUrl: record.itinerary_pdf_url || '',
    departureType: fixedDeparture ? 'fixed' : 'flexible',
    upcomingDepartures,
    nearestDepartureDate: upcomingDepartures[0]?.departure_date || null,
    itinerary: itinerary.map((day) => ({
      id: day.id,
      dayNumber: day.day_number ?? day.dayNumber,
      title: day.title || '',
      description: day.description || '',
      overnightLocation: day.overnight_location || day.overnightLocation || '',
      imageUrl: day.image_url || day.imageUrl || '',
      highlights: day.highlights || '',
      stay: day.stay || '',
      meals: day.meals || '',
    })),
    hotels: hotelRows.map((hotel) => ({
      id: hotel.id,
      sortOrder: hotel.sort_order,
      imageUrl: hotel.image_url || '',
      nights: hotel.nights || '',
      city: hotel.city || '',
      name: hotel.name || '',
      isOrSimilar: hotel.is_or_similar === true,
      dayLabel: hotel.day_label || '',
      meals: hotel.meals || '',
      category: hotel.category || '',
      mapUrl: hotel.map_url || '',
    })),
    featured: record.is_featured === true,
    published: record.status === 'published' && destination?.is_published === true,
    status: record.status,
  }
}

function mapDestinationRecord(record) {
  return {
    id: record.id,
    name: record.name,
    slug: record.slug,
    description: record.description || '',
    tagline: record.description || '',
    region: '',
    image: record.cover_image_url || null,
    published: record.is_published === true,
  }
}

async function getImageRows(packageIds) {
  if (!packageIds.length) return []
  const { data, error } = await supabase
    .from('package_images')
    .select(PACKAGE_IMAGE_COLUMNS)
    .in('package_id', packageIds)
    .order('sort_order', { ascending: true })

  if (error) throw new Error(`Unable to load package images: ${error.message}`)
  return data || []
}

async function mapPackageRecords(records) {
  if (!records.length) return []
  const packageIds = records.map((record) => record.id)
  const [imageRows, batchRows, destinationLinkRows] = await Promise.all([
    getImageRows(packageIds),
    getBatchRows(records.filter((record) => record.departure_type === 'fixed').map((record) => record.id)),
    getPackageDestinationRows(packageIds),
  ])
  const imagesByPackage = new Map()
  for (const image of imageRows) {
    const images = imagesByPackage.get(image.package_id) || []
    images.push(image)
    imagesByPackage.set(image.package_id, images)
  }
  const batchesByPackage = new Map()
  for (const batch of batchRows) {
    const batches = batchesByPackage.get(batch.package_id) || []
    batches.push(batch)
    batchesByPackage.set(batch.package_id, batches)
  }
  const destinationsByPackage = new Map()
  for (const row of destinationLinkRows) {
    const list = destinationsByPackage.get(row.package_id) || []
    list.push(row)
    destinationsByPackage.set(row.package_id, list)
  }
  return records.map((record) => mapPackageRecord(
    record,
    imagesByPackage.get(record.id) || [],
    [],
    batchesByPackage.get(record.id) || [],
    destinationsByPackage.get(record.id) || [],
  ))
}

async function getBatchRows(packageIds) {
  if (!packageIds.length) return []
  const { data, error } = await supabase
    .from('package_batches')
    .select('id, package_id, departure_date, return_date, price_override')
    .in('package_id', packageIds)
    .order('departure_date', { ascending: true })

  if (error) throw new Error(`Unable to load upcoming package departures: ${error.message}`)
  return data || []
}

function publishedPackageQuery(columns = PACKAGE_COLUMNS) {
  return supabase
    .from('packages')
    .select(columns)
    .eq('status', 'published')
    .eq('destination.is_published', true)
}

async function runPublishedPackageQuery(applyFilters) {
  let result = await applyFilters(publishedPackageQuery(PACKAGE_COLUMNS))
  if (result.error && isMissingRouteFieldsError(result.error)) {
    result = await applyFilters(publishedPackageQuery(LEGACY_PACKAGE_COLUMNS))
  }
  return result
}

export async function getPublishedDestinations() {
  const { data, error } = await supabase
    .from('destinations')
    .select(DESTINATION_COLUMNS)
    .eq('is_published', true)
    .order('name', { ascending: true })

  if (error) throw new Error(`Unable to load published destinations: ${error.message}`)
  return (data || []).map(mapDestinationRecord)
}

export async function getPublishedPackages() {
  const { data, error } = await runPublishedPackageQuery((query) => (
    query.order('sort_order', { ascending: true }).order('created_at', { ascending: false })
  ))
  if (error) throw new Error(`Unable to load published packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function getFeaturedPackages() {
  const { data, error } = await runPublishedPackageQuery((query) => (
    query.eq('is_featured', true).order('featured_order', { ascending: true }).order('created_at', { ascending: false })
  ))
  if (error) throw new Error(`Unable to load featured packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function getTrendingPackages() {
  const { data, error } = await runPublishedPackageQuery((query) => (
    query.eq('is_trending', true).order('sort_order', { ascending: true }).order('created_at', { ascending: false })
  ))
  if (error) throw new Error(`Unable to load trending packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function getPackageImages(packageId) {
  const { data, error } = await supabase
    .from('package_images')
    .select(PACKAGE_IMAGE_COLUMNS)
    .eq('package_id', packageId)
    .order('sort_order', { ascending: true })

  if (error) throw new Error(`Unable to load package images: ${error.message}`)
  return data || []
}

export async function getPackageItinerary(packageId) {
  const { data, error } = await supabase
    .from('itinerary_days')
    .select(ITINERARY_COLUMNS)
    .eq('package_id', packageId)
    .order('day_number', { ascending: true })

  if (error) throw new Error(`Unable to load package itinerary: ${error.message}`)
  return (data || []).map((day) => ({
    id: day.id,
    dayNumber: day.day_number,
    title: day.title || '',
    description: day.description || '',
    overnightLocation: day.overnight_location || '',
    imageUrl: day.image_url || '',
    highlights: day.highlights || '',
    stay: day.stay || '',
    meals: day.meals || '',
  }))
}

async function getPackageHotels(packageId) {
  const { data, error } = await supabase
    .from('package_hotels')
    .select(PACKAGE_HOTEL_COLUMNS)
    .eq('package_id', packageId)
    .order('sort_order', { ascending: true })

  if (error) throw new Error(`Unable to load package hotel cards: ${error.message}`)
  return data || []
}

export async function getPackageBySlug(slug) {
  const { data, error } = await runPublishedPackageQuery((query) => (
    query.eq('slug', slug).maybeSingle()
  ))

  if (error) throw new Error(`Unable to load package details: ${error.message}`)
  if (!data) return null

  const [images, itinerary, batches, destinationRows, hotels] = await Promise.all([
    getPackageImages(data.id),
    getPackageItinerary(data.id),
    data.departure_type === 'fixed' ? getBatchRows([data.id]) : Promise.resolve([]),
    getPackageDestinationRows([data.id]),
    getPackageHotels(data.id),
  ])
  return mapPackageRecord(data, images, itinerary, batches, destinationRows, hotels)
}

export async function getDestinationBySlug(slug) {
  const { data, error } = await supabase
    .from('destinations')
    .select(DESTINATION_COLUMNS)
    .eq('slug', slug)
    .eq('is_published', true)
    .maybeSingle()

  if (error) throw new Error(`Unable to load destination: ${error.message}`)
  return data ? mapDestinationRecord(data) : null
}

export async function getPackagesByDestination(destinationId) {
  const [primaryResult, linkedResult] = await Promise.all([
    runPublishedPackageQuery((query) => (
      query
        .eq('destination_id', destinationId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: false })
    )),
    supabase
      .from('package_destinations')
      .select('package_id')
      .eq('destination_id', destinationId),
  ])

  if (primaryResult.error) throw new Error(`Unable to load destination packages: ${primaryResult.error.message}`)
  if (linkedResult.error && !isMissingPackageDestinationsError(linkedResult.error)) {
    throw new Error(`Unable to load destination packages: ${linkedResult.error.message}`)
  }

  const primaryRows = primaryResult.data || []
  const seenIds = new Set(primaryRows.map((record) => record.id))
  const extraIds = (linkedResult.data || [])
    .map((row) => row.package_id)
    .filter((id) => id && !seenIds.has(id))

  let extraRows = []
  if (extraIds.length) {
    const { data, error } = await runPublishedPackageQuery((query) => (
      query
        .in('id', extraIds)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: false })
    ))
    if (error) throw new Error(`Unable to load destination packages: ${error.message}`)
    extraRows = data || []
  }

  const merged = [...primaryRows, ...extraRows].sort((left, right) => {
    const orderDiff = (left.sort_order ?? 0) - (right.sort_order ?? 0)
    if (orderDiff !== 0) return orderDiff
    return String(right.created_at || '').localeCompare(String(left.created_at || ''))
  })

  return mapPackageRecords(merged)
}

export async function searchPublicTravel(query) {
  const normalizedQuery = query.trim().toLocaleLowerCase()
  if (!normalizedQuery) return []

  const [packageResult, destinationResult, packageLinksResult] = await Promise.all([
    supabase
      .from('packages')
      .select('id, name, slug, category, destination:destinations!packages_destination_id_fkey!inner(id, name, slug, is_published)')
      .eq('status', 'published')
      .eq('destination.is_published', true),
    supabase
      .from('destinations')
      .select('id, name, slug')
      .eq('is_published', true),
    supabase
      .from('package_destinations')
      .select('package_id, destination:destinations(name, is_published)'),
  ])

  if (packageResult.error) throw new Error(`Unable to search published packages: ${packageResult.error.message}`)
  if (destinationResult.error) throw new Error(`Unable to search published destinations: ${destinationResult.error.message}`)
  if (packageLinksResult.error && !isMissingPackageDestinationsError(packageLinksResult.error)) {
    throw new Error(`Unable to search published package destinations: ${packageLinksResult.error.message}`)
  }

  const extraDestNamesByPkg = new Map()
  for (const row of packageLinksResult.data || []) {
    const dest = relatedDestination(row.destination)
    if (!dest?.is_published || !dest.name) continue
    const list = extraDestNamesByPkg.get(row.package_id) || []
    if (!list.includes(dest.name)) list.push(dest.name)
    extraDestNamesByPkg.set(row.package_id, list)
  }

  const packageMatches = (packageResult.data || [])
    .filter((record) => {
      const destination = relatedDestination(record.destination)
      const allDestNames = [destination?.name, ...(extraDestNamesByPkg.get(record.id) || [])].filter(Boolean)
      return [record.name, record.category, ...allDestNames]
        .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
    })
    .map((record) => {
      const primaryName = relatedDestination(record.destination)?.name || ''
      const allNames = [...new Set([primaryName, ...(extraDestNamesByPkg.get(record.id) || [])].filter(Boolean))]
      return {
        id: record.id,
        name: record.name,
        detail: allNames.join(', '),
        href: `/packages/${record.slug}`,
        type: 'package',
      }
    })
  const destinationMatches = (destinationResult.data || [])
    .filter((record) => record.name.toLocaleLowerCase().includes(normalizedQuery))
    .map((record) => ({
      id: record.id,
      name: record.name,
      detail: 'Destination',
      href: `/destinations/${record.slug}`,
      type: 'destination',
    }))

  return [...packageMatches, ...destinationMatches].slice(0, 5)
}
