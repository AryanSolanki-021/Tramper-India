import { supabase } from '../lib/supabase'

export const DEFAULT_HERO_IMAGE_URL = 'https://images.unsplash.com/photo-1500534623283-312aade485b7?auto=format&fit=crop&w=1200&q=80'

const HERO_MEDIA_COLUMNS = 'id, media_type, video_cloudinary_public_id, video_secure_url, poster_cloudinary_public_id, poster_secure_url, mobile_video_enabled, is_published, updated_at, updated_by'

export async function fetchPublishedHeroMedia() {
  const { data, error } = await supabase
    .from('site_hero_media')
    .select(HERO_MEDIA_COLUMNS)
    .eq('is_published', true)
    .maybeSingle()
  if (error) throw error
  return data
}

export function heroMediaErrorMessage(error) {
  if (error?.code === 'PGRST202') {
    return 'Hero media is not configured. Review and apply the site-hero-media SQL migration first.'
  }
  if (['PGRST204', 'PGRST205', '42P01'].includes(error?.code)) {
    return 'The site_hero_media table is unavailable. Confirm the SQL migration and refresh the Supabase API schema cache.'
  }
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return `Supabase permission error: ${error.message}`
  }
  return error?.message || 'The hero media request failed. Please try again.'
}

export const defaultHeroMedia = {
  media_type: 'image',
  video_cloudinary_public_id: null,
  video_secure_url: null,
  poster_cloudinary_public_id: null,
  poster_secure_url: DEFAULT_HERO_IMAGE_URL,
  mobile_video_enabled: true,
  is_published: true,
}
