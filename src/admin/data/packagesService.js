import { supabase } from '../../lib/supabase'
import {
  getDepartureCalendarDate,
  validateDepartureBatches,
} from '../../services/packageDepartures'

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
  'destination:destinations(name,is_published,cover_image_url)',
].join(', ')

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
  const { data, error } = await supabase
    .from('packages')
    .select(PACKAGE_COLUMNS)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })

  if (error) throw error
  if (!data.length) return data

  const [imageResult, batchResult] = await Promise.all([
    supabase.from('package_images')
      .select('package_id, cloudinary_public_id, secure_url, alt_text, image_type, sort_order')
      .in('package_id', data.map((item) => item.id))
      .order('sort_order', { ascending: true }),
    supabase.from('package_batches')
      .select('id, package_id, departure_date, return_date, price_override, created_at, updated_at')
      .in('package_id', data.map((item) => item.id))
      .order('departure_date', { ascending: true }),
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

  return data.map((item) => {
    const images = imagesByPackage.get(item.id) || []
    const batches = batchesByPackage.get(item.id) || []
    if (!images.length) return { ...item, batches }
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
      cover_image_url: cover?.secure_url || item.cover_image_url || null,
      gallery_image_urls: galleryEntries.map((image) => image.secure_url),
    }
  })
}

export async function fetchPackageWithItinerary(id) {
  const [packageResult, itineraryResult, imageResult, batchResult] = await Promise.all([
    supabase.from('packages').select(PACKAGE_COLUMNS).eq('id', id).single(),
    supabase.from('itinerary_days')
      .select('id, package_id, day_number, title, description, overnight_location')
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
  ])

  if (packageResult.error) throw packageResult.error
  if (itineraryResult.error) throw itineraryResult.error
  if (imageResult.error) throw imageResult.error
  if (batchResult.error) throw batchResult.error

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
    package: packageResult.data,
    itinerary: itineraryResult.data,
    batches: batchResult.data || [],
    images,
    coverImage,
    galleryImages,
  }
}

export async function savePackageWithItinerary(packageId, input, itinerary, expectedUpdatedAt = null) {
  const slug = slugifyPackage(input.slug)
  if (!input.name?.trim()) throw new Error('Package name is required.')
  if (!input.destination_id) throw new Error('Select a valid destination.')
  if (!slug) throw new Error('Package slug is required.')
  if (!Array.isArray(itinerary)) throw new Error('Package itinerary must be a list of days.')

  const price = input.price === '' || input.price === null || input.price === undefined ? null : Number(input.price)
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
    p_destination_id: input.destination_id,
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
  return { ...data, package: updatedPackage || data.package }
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
    return 'Package saving is not configured yet. Apply the latest package-management SQL migrations, then try again.'
  }
  if (error?.code === '40001') return error.message
  if (['PGRST205', '42P01'].includes(error?.code) && /package_images/i.test(error?.message || '')) {
    return 'The package_images table is unavailable. Confirm the table and its expected columns are present in Supabase.'
  }
  return error?.message || 'The package request failed. Please try again.'
}
