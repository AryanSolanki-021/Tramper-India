import { supabase } from '../lib/supabase'

export const PUBLIC_GALLERY_COLUMNS = [
  'id',
  'cloudinary_public_id',
  'secure_url',
  'title',
  'caption',
  'alt_text',
  'destination_id',
  'is_published',
  'sort_order',
  'created_at',
].join(', ')

export async function fetchPublicGalleryImages() {
  const { data, error } = await supabase
    .from('gallery_images')
    .select(PUBLIC_GALLERY_COLUMNS)
    .eq('is_published', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

export function publicGalleryErrorMessage(error) {
  if (error?.code === 'PGRST205' || error?.code === '42P01') {
    return 'Gallery content is not available right now.'
  }
  return error?.message || 'Gallery content could not be loaded.'
}
