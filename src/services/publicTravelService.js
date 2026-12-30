import { supabase } from '../lib/supabase'
import { parseTextEntries } from './packageDetails'
import {
  formatDeparturePrice,
  getEffectiveDeparturePrice,
  getUpcomingDepartureBatches,
} from './packageDepartures'

const DESTINATION_COLUMNS = 'id, name, slug, description, cover_image_url, is_published, created_at'
const PACKAGE_COLUMNS = [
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
  'destination:destinations!inner(id, name, slug, description, cover_image_url, is_published)',
].join(', ')
const PACKAGE_IMAGE_COLUMNS = 'package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order'
const ITINERARY_COLUMNS = 'id, package_id, day_number, title, description, overnight_location'

function relatedDestination(value) {
  return Array.isArray(value) ? value[0] || null : value || null
}

function formatPrice(price) {
  if (price === null || price === undefined || price === '') return '₹—'
  const amount = Number(price)
  if (!Number.isFinite(amount)) return '₹—'
  return `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

function mapPackageRecord(record, imageRows = [], itinerary = [], batchRows = []) {
  const destination = relatedDestination(record.destination)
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
  const priceCandidates = upcomingDepartures
    .map((batch) => getEffectiveDeparturePrice(batch, record.price))
    .filter((price) => price !== null && Number.isFinite(price))
  const fixedDeparture = record.departure_type === 'fixed'
  const startingPrice = fixedDeparture
    ? priceCandidates.length ? formatDeparturePrice(Math.min(...priceCandidates)) : 'Dates to be announced'
    : formatPrice(record.price)

  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    destination: destination?.name || '',
    destinationId: record.destination_id,
    destinationSlug: destination?.slug || '',
    destinationDescription: destination?.description || '',
    category: record.category || '',
    durationDays: record.duration_days ?? null,
    durationNights: record.duration_nights ?? null,
    startingPrice,
    price: record.price === null || record.price === undefined ? null : Number(record.price),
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
    sortOrder: record.sort_order ?? 0,
    featuredOrder: record.featured_order ?? 0,
    isTrending: record.is_trending === true,
    itineraryPdfUrl: record.itinerary_pdf_url || '',
    departureType: fixedDeparture ? 'fixed' : 'flexible',
    upcomingDepartures,
    nearestDepartureDate: upcomingDepartures[0]?.departure_date || null,
    itinerary: itinerary.map((day) => ({
      id: day.id,
      dayNumber: day.day_number,
      title: day.title || '',
      description: day.description || '',
      overnightLocation: day.overnight_location || '',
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
  const [imageRows, batchRows] = await Promise.all([
    getImageRows(records.map((record) => record.id)),
    getBatchRows(records.filter((record) => record.departure_type === 'fixed').map((record) => record.id)),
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
  return records.map((record) => mapPackageRecord(
    record,
    imagesByPackage.get(record.id) || [],
    [],
    batchesByPackage.get(record.id) || [],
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

function publishedPackageQuery() {
  return supabase
    .from('packages')
    .select(PACKAGE_COLUMNS)
    .eq('status', 'published')
    .eq('destination.is_published', true)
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
  const { data, error } = await publishedPackageQuery()
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })
  if (error) throw new Error(`Unable to load published packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function getFeaturedPackages() {
  const { data, error } = await publishedPackageQuery()
    .eq('is_featured', true)
    .order('featured_order', { ascending: true })
    .order('created_at', { ascending: false })
  if (error) throw new Error(`Unable to load featured packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function getTrendingPackages() {
  const { data, error } = await publishedPackageQuery()
    .eq('is_trending', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })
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
  }))
}

export async function getPackageBySlug(slug) {
  const { data, error } = await publishedPackageQuery()
    .eq('slug', slug)
    .maybeSingle()

  if (error) throw new Error(`Unable to load package details: ${error.message}`)
  if (!data) return null

  const [images, itinerary, batches] = await Promise.all([
    getPackageImages(data.id),
    getPackageItinerary(data.id),
    data.departure_type === 'fixed' ? getBatchRows([data.id]) : Promise.resolve([]),
  ])
  return mapPackageRecord(data, images, itinerary, batches)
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
  const { data, error } = await publishedPackageQuery()
    .eq('destination_id', destinationId)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })

  if (error) throw new Error(`Unable to load destination packages: ${error.message}`)
  return mapPackageRecords(data || [])
}

export async function searchPublicTravel(query) {
  const normalizedQuery = query.trim().toLocaleLowerCase()
  if (!normalizedQuery) return []

  const [packageResult, destinationResult] = await Promise.all([
    supabase
      .from('packages')
      .select('id, name, slug, category, destination:destinations!inner(name, slug, is_published)')
      .eq('status', 'published')
      .eq('destination.is_published', true),
    supabase
      .from('destinations')
      .select('id, name, slug')
      .eq('is_published', true),
  ])

  if (packageResult.error) throw new Error(`Unable to search published packages: ${packageResult.error.message}`)
  if (destinationResult.error) throw new Error(`Unable to search published destinations: ${destinationResult.error.message}`)

  const packageMatches = (packageResult.data || [])
    .filter((record) => {
      const destination = relatedDestination(record.destination)
      return [record.name, record.category, destination?.name]
        .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
    })
    .map((record) => ({
      id: record.id,
      name: record.name,
      detail: relatedDestination(record.destination)?.name || '',
      href: `/packages/${record.slug}`,
      type: 'package',
    }))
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
