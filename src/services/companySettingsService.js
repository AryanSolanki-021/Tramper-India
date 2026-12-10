import { supabase } from '../lib/supabase'

export const DEFAULT_COMPANY_SETTINGS = {
  companyName: 'TRAMPER India',
  contactEmail: '',
  contactPhone: '',
  whatsappNumber: '',
  officeAddress: '',
  instagramUrl: '',
  facebookUrl: '',
  youtubeUrl: '',
}

const SETTINGS_COLUMNS = [
  'id',
  'company_name',
  'contact_email',
  'contact_phone',
  'whatsapp_number',
  'office_address',
  'instagram_url',
  'facebook_url',
  'youtube_url',
].join(', ')

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/

export class CompanySettingsValidationError extends Error {
  constructor(fieldErrors) {
    super('Review the highlighted company settings.')
    this.name = 'CompanySettingsValidationError'
    this.fieldErrors = fieldErrors
  }
}

function mapSettingsRecord(record) {
  return {
    companyName: record.company_name || DEFAULT_COMPANY_SETTINGS.companyName,
    contactEmail: record.contact_email || '',
    contactPhone: record.contact_phone || '',
    whatsappNumber: record.whatsapp_number || '',
    officeAddress: record.office_address || '',
    instagramUrl: record.instagram_url || '',
    facebookUrl: record.facebook_url || '',
    youtubeUrl: record.youtube_url || '',
  }
}

function normalizeInternationalNumber(value, field, label, fieldErrors) {
  const input = String(value || '').trim()
  if (!input) return null
  if (!/^[+0-9\s().-]+$/.test(input)) {
    fieldErrors[field] = `${label} must include an international country code, for example +14155552671.`
    return null
  }
  const normalized = input.replace(/[()\s.-]/g, '')
  if (!E164_PATTERN.test(normalized)) {
    fieldErrors[field] = `${label} must be in international E.164 format, such as +14155552671.`
    return null
  }
  return normalized
}

function normalizeSocialUrl(value, field, label, fieldErrors) {
  const input = String(value || '').trim()
  if (!input) return null
  if (/\s/.test(input)) {
    fieldErrors[field] = `${label} must be a valid HTTPS URL.`
    return null
  }
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      fieldErrors[field] = `${label} must be a valid HTTPS URL.`
      return null
    }
    return url.toString()
  } catch {
    fieldErrors[field] = `${label} must be a valid HTTPS URL.`
    return null
  }
}

export function validateCompanySettings(input) {
  const fieldErrors = {}
  const companyName = String(input.companyName || '').trim()
  const contactEmail = String(input.contactEmail || '').trim()
  const officeAddress = String(input.officeAddress || '').trim()

  if (!companyName) fieldErrors.companyName = 'Company name is required.'
  else if (companyName.length > 120) fieldErrors.companyName = 'Company name must be 120 characters or fewer.'
  if (contactEmail && (!EMAIL_PATTERN.test(contactEmail) || contactEmail.length > 254)) {
    fieldErrors.contactEmail = 'Enter a valid contact email address.'
  }
  if (officeAddress.length > 500) fieldErrors.officeAddress = 'Office address must be 500 characters or fewer.'

  const contactPhone = normalizeInternationalNumber(input.contactPhone, 'contactPhone', 'Contact phone number', fieldErrors)
  const whatsappNumber = normalizeInternationalNumber(input.whatsappNumber, 'whatsappNumber', 'WhatsApp number', fieldErrors)
  const instagramUrl = normalizeSocialUrl(input.instagramUrl, 'instagramUrl', 'Instagram URL', fieldErrors)
  const facebookUrl = normalizeSocialUrl(input.facebookUrl, 'facebookUrl', 'Facebook URL', fieldErrors)
  const youtubeUrl = normalizeSocialUrl(input.youtubeUrl, 'youtubeUrl', 'YouTube URL', fieldErrors)

  if (Object.keys(fieldErrors).length) throw new CompanySettingsValidationError(fieldErrors)

  return {
    companyName,
    contactEmail: contactEmail || null,
    contactPhone,
    whatsappNumber,
    officeAddress: officeAddress || null,
    instagramUrl,
    facebookUrl,
    youtubeUrl,
  }
}

export async function fetchCompanySettings() {
  const { data, error } = await supabase
    .from('site_settings')
    .select(SETTINGS_COLUMNS)
    .eq('id', 1)
    .maybeSingle()

  if (error) throw error
  if (!data) throw new Error('The site_settings singleton row is missing. Apply the reviewed site settings migration.')
  return mapSettingsRecord(data)
}

export async function saveCompanySettings(input) {
  const settings = validateCompanySettings(input)
  const { data, error } = await supabase
    .from('site_settings')
    .upsert({
      id: 1,
      company_name: settings.companyName,
      contact_email: settings.contactEmail,
      contact_phone: settings.contactPhone,
      whatsapp_number: settings.whatsappNumber,
      office_address: settings.officeAddress,
      instagram_url: settings.instagramUrl,
      facebook_url: settings.facebookUrl,
      youtube_url: settings.youtubeUrl,
    }, { onConflict: 'id' })
    .select(SETTINGS_COLUMNS)
    .single()

  if (error) throw error
  if (!data) throw new Error('Supabase did not return the saved company settings.')
  return mapSettingsRecord(data)
}

export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim() || /\s/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password
  } catch {
    return false
  }
}

export function buildWhatsAppUrl(value) {
  if (typeof value !== 'string' || !E164_PATTERN.test(value)) return ''
  return `https://wa.me/${value.slice(1)}`
}

export function buildTelephoneHref(value) {
  return typeof value === 'string' && E164_PATTERN.test(value) ? `tel:${value}` : ''
}

export function companySettingsErrorMessage(error) {
  if (error?.code === 'PGRST205' || error?.code === '42P01') {
    return 'Company settings storage is unavailable. Confirm the site_settings migration is applied and the Supabase API schema cache is refreshed.'
  }
  if (error?.code === '42501' || /permission denied|not authorized/i.test(error?.message || '')) {
    return 'Supabase denied access to company settings. Confirm this account is an authorized administrator.'
  }
  return error?.message || 'Company settings could not be saved. Please try again.'
}
