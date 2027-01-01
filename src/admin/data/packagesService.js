import { supabase } from '../../lib/supabase'
import {
  getDepartureCalendarDate,
  validateDepartureBatches,
} from '../../services/packageDepartures'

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
  'destination:destinations!packages_destination_id_fkey(id,name,slug,is_published,cover_image_url)',
]
const LEGACY_PACKAGE_COLUMNS = BASE_PACKAGE_COLUMNS.join(', ')
const PACKAGE_COLUMNS = [...BASE_PACKAGE_COLUMNS, 'route', 'starting_locations'].join(', ')
const PACKAGE_HOTEL_COLUMNS = 'id, package_id, sort_order, image_url, nights, city, name, is_or_similar, day_label, meals, category, map_url'

function isMissingRouteFieldsError(error) {
  return ['42703', 'PGRST204', 'PGRST202'].includes(error?.code)
    && /\b(route|starting_locations|save_admin_package_route_fields)\b/i.test(error?.message || '')
}

function isMissingPackageDestinationsError(error) {
  return ['PGRST205', '42P01', 'PGRST202'].includes(error?.code)
    && /package_destinations/i.test(error?.message || '')
}

function normalizeDestinationIds(input) {
  const candidates = Array.isArray(input?.destination_ids) && input.destination_ids.length
    ? input.destination_ids
    : input?.destination_id
      ? [input.destination_id]
      : []
  return [...new Set(candidates.map((value) => String(value || '').trim()).filter(Boolean))]
}

function resolvePackageDestinations(item, linkRows = []) {
  const primary = item.destination
    ? { id: item.destination_id, ...item.destination }
    : null
  const byId = new Map()
  if (primary?.id) byId.set(primary.id, primary)
  for (const row of linkRows) {
    const dest = Array.isArray(row.destination) ? row.destination[0] : row.destination
    const destId = row.destination_id || dest?.id
    if (destId && dest && !byId.has(destId)) {
      byId.set(destId, { id: destId, ...dest })
    }
  }
  const destinations = [...byId.values()]
  const destination_ids = destinations.map((dest) => dest.id)
  if (!destination_ids.length && item.destination_id) {
    destination_ids.push(item.destination_id)
  }
  return { destinations, destination_ids }
}

async function fetchPackageDestinationRows(packageIds) {
  if (!packageIds.length) return []
  const { data, error } = await supabase
    .from('package_destinations')
    .select('package_id, destination_id, destination:destinations(id,name,slug,is_published,cover_image_url)')
    .in('package_id', packageIds)
  if (error) {
    if (isMissingPackageDestinationsError(error)) return []
    throw error
  }
  return data || []
}

export function slugifyPackage(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

export async function uploadPackageItineraryPdf(file, slug) {
  if (!file) throw new Error('Select a PDF file to upload.')
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')
  if (!isPdf) throw new Error('Only PDF files are supported for the itinerary upload.')

  const safeSlug = slugifyPackage(slug) || 'package'
  const filePath = `${safeSlug}-${Date.now()}.pdf`
  const { error: uploadError } = await supabase.storage
    .from('package-pdfs')
    .upload(filePath, file, { contentType: 'application/pdf', upsert: true })

  if (uploadError) throw uploadError

  const { data } = supabase.storage.from('package-pdfs').getPublicUrl(filePath)
  if (!data?.publicUrl) throw new Error('Unable to resolve the uploaded PDF public URL.')
  return data.publicUrl
}

export async function fetchPackages() {
  let { data, error } = await supabase
    .from('packages')
    .select(PACKAGE_COLUMNS)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })

  if (error && isMissingRouteFieldsError(error)) {
    ;({ data, error } = await supabase
      .from('packages')
      .select(LEGACY_PACKAGE_COLUMNS)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: false }))
  }

  if (error) throw error
  if (!data.length) return data

  const packageIds = data.map((item) => item.id)
  const [imageResult, batchResult, destinationLinkRows] = await Promise.all([
    supabase.from('package_images')
      .select('package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order')
      .in('package_id', packageIds)
      .order('sort_order', { ascending: true }),
    supabase.from('package_batches')
      .select('id, package_id, departure_date, return_date, price_override, created_at, updated_at')
      .in('package_id', packageIds)
      .order('departure_date', { ascending: true }),
    fetchPackageDestinationRows(packageIds),
  ])
  if (imageResult.error) throw imageResult.error
  if (batchResult.error) throw batchResult.error
  const imageRows = imageResult.data || []
  const batchRows = batchResult.data || []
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

  return data.map((item) => {
    const images = imagesByPackage.get(item.id) || []
    const batches = batchesByPackage.get(item.id) || []
    const { destinations, destination_ids } = resolvePackageDestinations(
      item,
      destinationsByPackage.get(item.id) || [],
    )
    if (!images.length) return { ...item, batches, destinations, destination_ids }
    const cover = images.find((image) => image.image_type === 'cover')
    const galleryEntries = images
      .filter((image) => image.image_type === 'gallery')
      .map((image) => ({ secure_url: image.secure_url, sort_order: image.sort_order }))
    const galleryUrlSet = new Set(galleryEntries.map((image) => image.secure_url))
    for (const [sort_order, secure_url] of (item.gallery_image_urls || []).entries()) {
      if (!galleryUrlSet.has(secure_url)) galleryEntries.push({ secure_url, sort_order })
    }
    galleryEntries.sort((left, right) => left.sort_order - right.sort_order)
    return {
      ...item,
      batches,
      destinations,
      destination_ids,
      cover_image_url: cover?.secure_url || item.cover_image_url || null,
      gallery_image_urls: galleryEntries.map((image) => image.secure_url),
    }
  })
}

export async function fetchPackageWithItinerary(id) {
  const packageQuery = async () => {
    let result = await supabase.from('packages').select(PACKAGE_COLUMNS).eq('id', id).single()
    if (result.error && isMissingRouteFieldsError(result.error)) {
      result = await supabase.from('packages').select(LEGACY_PACKAGE_COLUMNS).eq('id', id).single()
    }
    return result
  }
  const [packageResult, itineraryResult, imageResult, batchResult, hotelResult, destinationLinkRows] = await Promise.all([
    packageQuery(),
    supabase.from('itinerary_days')
      .select('id, package_id, day_number, title, description, overnight_location, image_url, highlights, stay, meals')
      .eq('package_id', id)
      .order('day_number', { ascending: true }),
    supabase.from('package_images')
      .select('package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order')
      .eq('package_id', id)
      .order('sort_order', { ascending: true }),
    supabase.from('package_batches')
      .select('id, package_id, departure_date, return_date, price_override, created_at, updated_at')
      .eq('package_id', id)
      .order('departure_date', { ascending: true }),
    supabase.from('package_hotels')
      .select(PACKAGE_HOTEL_COLUMNS)
      .eq('package_id', id)
      .order('sort_order', { ascending: true }),
    fetchPackageDestinationRows([id]),
  ])

  if (packageResult.error) throw packageResult.error
  if (itineraryResult.error) throw itineraryResult.error
  if (imageResult.error) throw imageResult.error
  if (batchResult.error) throw batchResult.error
  if (hotelResult.error) throw hotelResult.error

  const { destinations, destination_ids } = resolvePackageDestinations(
    packageResult.data,
    destinationLinkRows,
  )

  const images = imageResult.data || []
  const coverImage = images.find((image) => image.image_type === 'cover') || (
    packageResult.data.cover_image_url
      ? {
          cloudinary_public_id: null,
          secure_url: packageResult.data.cover_image_url,
          alt_text: `${packageResult.data.name} cover`,
          image_type: 'cover',
          legacy: true,
        }
      : null
  )
  const persistedGallery = images.filter((image) => image.image_type === 'gallery')
  const persistedUrls = new Set(images.map((image) => image.secure_url))
  const legacyGallery = (packageResult.data.gallery_image_urls || [])
    .filter((secure_url) => !persistedUrls.has(secure_url))
    .map((secure_url, sort_order) => ({
        cloudinary_public_id: null,
        secure_url,
        alt_text: `${packageResult.data.name} gallery image ${sort_order + 1}`,
        image_type: 'gallery',
        sort_order,
        legacy: true,
      }))
  const galleryImages = [...persistedGallery, ...legacyGallery]
    .sort((left, right) => left.sort_order - right.sort_order)

  return {
    package: { ...packageResult.data, destinations, destination_ids },
    itinerary: itineraryResult.data,
    hotels: hotelResult.data || [],
    batches: batchResult.data || [],
    images,
    coverImage,
    galleryImages,
  }
}

export async function savePackageWithItinerary(packageId, input, itinerary, expectedUpdatedAt = null) {
  const slug = slugifyPackage(input.slug)
  const destinationIds = normalizeDestinationIds(input)
  const primaryDestinationId = destinationIds[0] || ''
  if (!input.name?.trim()) throw new Error('Package name is required.')
  if (!primaryDestinationId) throw new Error('Select at least one valid destination.')
  if (!slug) throw new Error('Package slug is required.')
  if (!Array.isArray(itinerary)) throw new Error('Package itinerary must be a list of days.')

  const rawPrice = typeof input.price === 'string' ? input.price.trim() : input.price
  const price = rawPrice === '' || rawPrice === null || rawPrice === undefined ? null : Number(rawPrice)
  const durationDays = input.duration_days === '' || input.duration_days === null || input.duration_days === undefined
    ? null
    : Number(input.duration_days)
  const durationNights = input.duration_nights === '' || input.duration_nights === null || input.duration_nights === undefined
    ? null
    : Number(input.duration_nights)
  const sortOrder = input.sort_order === '' || input.sort_order === null || input.sort_order === undefined
    ? 0
    : Number(input.sort_order)
  const featuredOrder = input.featured_order === '' || input.featured_order === null || input.featured_order === undefined
    ? 0
    : Number(input.featured_order)
  if (!Number.isInteger(sortOrder)) throw new Error('Sort order must be a whole number.')
  if (!Number.isInteger(featuredOrder)) throw new Error('Featured order must be a whole number.')
  if (price !== null && (!Number.isFinite(price) || price < 0)) throw new Error('Enter a non-negative package price.')
  if (!Number.isInteger(durationDays) || durationDays < 1) throw new Error('Package duration must be at least one day.')
  if (durationNights !== null && (!Number.isInteger(durationNights) || durationNights < 0)) {
    throw new Error('Package duration in nights must be a non-negative whole number.')
  }
  if (!['draft', 'published', 'archived'].includes(input.status || 'draft')) {
    throw new Error('Select a valid package status.')
  }
  const batches = (input.batches || [])
    .filter((batch) => batch.departure_date || batch.return_date)
    .map((batch) => ({
      id: batch.id || null,
      departure_date: batch.departure_date || '',
      return_date: batch.return_date || '',
      price_override: batch.price_override === '' || batch.price_override === null || batch.price_override === undefined
        ? null
        : Number(batch.price_override),
    }))
    .sort((left, right) => left.departure_date.localeCompare(right.departure_date))
  const batchErrors = validateDepartureBatches(batches, {
    today: getDepartureCalendarDate(),
    allowIncomplete: (input.status || 'draft') !== 'published',
    requireUpcoming: input.departure_type === 'fixed' && input.status === 'published',
    packagePrice: price,
  })
  if (batchErrors.length) throw new Error(batchErrors[0])
  const persistedBatches = batches.filter((batch) => batch.departure_date && batch.return_date)

  const packagePayload = {
    p_package_id: packageId || null,
    p_destination_id: primaryDestinationId,
    p_name: input.name.trim(),
    p_slug: slug,
    p_description: input.detailed_description?.trim() || null,
    p_short_description: input.short_description?.trim() || null,
    p_category: input.category?.trim() || null,
    p_price: price,
    p_price_basis: input.price_basis?.trim() || null,
    p_duration_days: durationDays,
    p_duration_nights: durationNights,
    p_inclusions: input.inclusions || [],
    p_exclusions: input.exclusions || [],
    p_status: input.status || 'draft',
    p_is_featured: input.is_featured === true,
    p_cover_image_url: input.cover_image_url?.trim() || null,
    p_gallery_image_urls: input.gallery_image_urls || [],
    p_notes: input.notes || [],
    p_pricing_terms: input.pricing_terms?.trim() || null,
    p_itinerary: itinerary.map((day, index) => ({
      day_number: index + 1,
      title: day.title,
      description: day.description,
      overnight_location: day.overnight_location || null,
    })),
    p_expected_updated_at: expectedUpdatedAt,
    p_departure_type: input.departure_type || 'flexible',
    p_batches: persistedBatches,
  }

  const { data, error } = await supabase.rpc('save_admin_package_with_departures', packagePayload)
  if (error) throw error
  if (!data?.package?.id) throw new Error('Supabase did not return the saved package record.')

  const { data: updatedPackage, error: extrasError } = await supabase.rpc('save_admin_package_extras', {
    p_package_id: data.package.id,
    p_hotel_options: input.hotel_options?.trim() || null,
    p_sort_order: sortOrder,
    p_featured_order: featuredOrder,
    p_is_trending: input.is_trending === true,
    p_itinerary_pdf_url: input.itinerary_pdf_url?.trim() || null,
  })
  if (extrasError) throw extrasError

  let finalPackage = updatedPackage || data.package
  const trimmedRoute = input.route?.trim() || null
  const trimmedStartingLocations = input.starting_locations?.trim() || null
  if (trimmedRoute !== null || trimmedStartingLocations !== null || input.route !== undefined || input.starting_locations !== undefined) {
    const { data: routeUpdatedPackage, error: routeError } = await supabase.rpc('save_admin_package_route_fields', {
      p_package_id: data.package.id,
      p_route: trimmedRoute,
      p_starting_locations: trimmedStartingLocations,
    })
    if (routeError) {
      if (!isMissingRouteFieldsError(routeError)) throw routeError
      if (trimmedRoute !== null || trimmedStartingLocations !== null) {
        throw new Error('Route and starting locations are not configured yet. Apply the latest route/starting_locations SQL migration, then try again.')
      }
    } else if (routeUpdatedPackage) {
      finalPackage = routeUpdatedPackage
    }
  }

  const { error: itineraryDetailsError } = await supabase.rpc('save_admin_package_itinerary_details', {
    p_package_id: data.package.id,
    p_itinerary: itinerary.map((day, index) => ({
      day_number: index + 1,
      image_url: day.image_url?.trim() || null,
      highlights: day.highlights?.trim() || null,
      stay: day.stay?.trim() || null,
      meals: day.meals?.trim() || null,
    })),
  })
  if (itineraryDetailsError) throw itineraryDetailsError

  const { error: hotelsError } = await supabase.rpc('save_admin_package_hotels', {
    p_package_id: data.package.id,
    p_hotels: (input.hotels || []).map((hotel, index) => ({
      sort_order: index,
      image_url: hotel.image_url?.trim() || null,
      nights: hotel.nights?.trim() || null,
      city: hotel.city?.trim() || null,
      name: hotel.name?.trim() || null,
      is_or_similar: hotel.is_or_similar === true,
      day_label: hotel.day_label?.trim() || null,
      meals: hotel.meals?.trim() || null,
      category: hotel.category?.trim() || null,
      map_url: hotel.map_url?.trim() || null,
    })),
  })
  if (hotelsError) throw hotelsError

  const { error: trainTimingsError } = await supabase.rpc('save_admin_package_train_timings', {
    p_package_id: data.package.id,
    p_train_timings: (input.train_timings || [])
      .map((timing) => ({
        train_no: timing.train_no?.trim() || null,
        train_name: timing.train_name?.trim() || null,
        from: timing.from?.trim() || null,
        to: timing.to?.trim() || null,
        departure: timing.departure?.trim() || null,
        arrival: timing.arrival?.trim() || null,
        day: timing.day?.trim() || null,
      }))
      .filter((timing) => Object.values(timing).some((value) => value !== null)),
  })
  if (trainTimingsError) throw trainTimingsError

  const { data: destinationsResult, error: destinationsError } = await supabase.rpc('save_admin_package_destinations', {
    p_package_id: data.package.id,
    p_destination_ids: destinationIds,
  })
  if (destinationsError) {
    if (isMissingPackageDestinationsError(destinationsError) && destinationIds.length <= 1) {
      return { ...data, package: { ...finalPackage, destination_ids: destinationIds } }
    }
    throw destinationsError
  }
  if (destinationsResult?.package) finalPackage = destinationsResult.package
  return { ...data, package: { ...finalPackage, destination_ids: destinationsResult?.destination_ids || destinationIds } }
}

export async function setPackageStatus(id, status, expectedUpdatedAt) {
  if (!['draft', 'published', 'archived'].includes(status)) {
    throw new Error('Select a valid package status.')
  }
  if (!expectedUpdatedAt) throw new Error('Reload the package before changing its status.')

  const { data, error } = await supabase.rpc('set_admin_package_status', {
    p_package_id: id,
    p_status: status,
    p_expected_updated_at: expectedUpdatedAt,
  })

  if (error) throw error
  if (!data?.package?.id) throw new Error('Supabase did not return the updated package record.')
  return data.package
}

export async function deletePackage(id) {
  const { error } = await supabase
    .from('packages')
    .delete()
    .eq('id', id)

  if (error) throw error
}

export function packageErrorMessage(error) {
  if (error?.code === '23505' && /departure dates/i.test(error.message || '')) {
    return 'Departure dates must be unique within a package.'
  }
  if (error?.code === '23505' && (
    error.constraint === 'itinerary_days_package_day_number_uidx'
    || /itinerary day numbers/i.test(error.message || '')
  )) {
    return 'Itinerary day numbers must be unique within a package.'
  }
  if (error?.code === '23505') return 'A package with this slug already exists. Choose a different slug.'
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  if (error?.code === 'PGRST202') {
    if (/save_admin_package_itinerary_details/i.test(error?.message || '')) {
      return 'Day-wise itinerary saving is not configured yet. Apply the day-wise itinerary SQL migration, then try again.'
    }
    if (/save_admin_package_hotels/i.test(error?.message || '')) {
      return 'Hotel card saving is not configured yet. Apply the package hotels SQL migration, then try again.'
    }
    if (/save_admin_package_train_timings/i.test(error?.message || '')) {
      return 'Train timing saving is not configured yet. Apply the package train timings SQL migration, then try again.'
    }
    return 'Package saving is not configured yet. Apply the latest package-management SQL migrations, then try again.'
  }
  if (error?.code === '40001') return error.message
  if (['PGRST205', '42P01'].includes(error?.code) && /package_images/i.test(error?.message || '')) {
    return 'The package_images table is unavailable. Confirm the table and its expected columns are present in Supabase.'
  }
  return error?.message || 'The package request failed. Please try again.'
}
