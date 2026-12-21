import { supabase } from '../../lib/supabase'

const DESTINATION_COLUMNS = 'id, name, slug, description, cover_image_url, is_published, created_at, updated_at'

function createServiceError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

function destinationPayload(input) {
  const name = input.name?.trim() || ''
  const slug = input.slug?.trim() || ''
  if (!name) throw new Error('Destination name is required.')
  if (!slug) throw new Error('Destination slug is required.')

  return {
    name,
    slug,
    description: input.description?.trim() || null,
    cover_image_url: input.cover_image_url?.trim() || null,
    is_published: input.is_published === true,
  }
}

async function ensureUniqueSlug(slug, excludedId) {
  let query = supabase.from('destinations').select('id').eq('slug', slug)
  if (excludedId) query = query.neq('id', excludedId)

  const { data, error } = await query.maybeSingle()
  if (error) throw error
  if (data) throw createServiceError('A destination with this slug already exists.', 'DESTINATION_SLUG_EXISTS')
}

export async function fetchDestinations() {
  const { data, error } = await supabase
    .from('destinations')
    .select(DESTINATION_COLUMNS)
    .order('created_at', { ascending: false })

  if (error) throw error
  return data
}

export async function createDestination(input) {
  const payload = destinationPayload(input)
  await ensureUniqueSlug(payload.slug)

  const { data, error } = await supabase
    .from('destinations')
    .insert(payload)
    .select(DESTINATION_COLUMNS)
    .single()

  if (error) throw error
  return data
}

export async function updateDestination(id, input, expectedUpdatedAt = input.updated_at) {
  const payload = destinationPayload(input)
  if (!expectedUpdatedAt) throw new Error('Reload the destination before saving changes.')
  await ensureUniqueSlug(payload.slug, id)

  const { data, error } = await supabase.rpc('update_admin_destination', {
    p_destination_id: id,
    p_name: payload.name,
    p_slug: payload.slug,
    p_description: payload.description,
    p_cover_image_url: payload.cover_image_url,
    p_is_published: payload.is_published,
    p_expected_updated_at: expectedUpdatedAt,
  })

  if (error) throw error
  if (!data?.destination?.id) throw new Error('Supabase did not return the updated destination record.')
  return data.destination
}

export async function deleteDestination(id, expectedUpdatedAt) {
  if (!expectedUpdatedAt) throw new Error('Reload the destination before deleting it.')
  const { count, error: packageError } = await supabase
    .from('packages')
    .select('id', { count: 'exact', head: true })
    .eq('destination_id', id)

  if (packageError) throw packageError
  if (count === null) {
    throw new Error('Could not verify whether packages reference this destination. It was not deleted.')
  }
  if (count > 0) {
    throw createServiceError(
      'This destination has packages assigned to it. Reassign or archive those packages before deleting it.',
      'DESTINATION_HAS_PACKAGES',
    )
  }

  const { data, error: deleteError } = await supabase.rpc('delete_admin_destination', {
    p_destination_id: id,
    p_expected_updated_at: expectedUpdatedAt,
  })

  if (deleteError) throw deleteError
  if (data?.id !== id) throw new Error('Supabase did not confirm the destination deletion.')
  return data
}

export function destinationErrorMessage(error) {
  if (error?.code === '23505' || error?.code === 'DESTINATION_SLUG_EXISTS') {
    return 'A destination with this slug already exists.'
  }
  if (error?.code === '23503' || error?.code === 'DESTINATION_HAS_PACKAGES') {
    return 'This destination has packages assigned to it. Reassign or archive those packages before deleting it.'
  }
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  return error?.message || 'The destination request failed. Please try again.'
}
