export const ENQUIRY_FIELD_LIMITS = {
  fullName: 120,
  mobileNumber: 32,
  email: 254,
  interestedPackage: 160,
  message: 1500,
}

const VALID_SOURCES = new Set(['header', 'home_enquiry', 'package_detail', 'contact_page'])
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const PHONE_CHARACTERS_PATTERN = /^\+?[\d\s().-]+$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ENQUIRY_BUSINESS_TIME_ZONE = import.meta.env.VITE_ENQUIRY_BUSINESS_TIME_ZONE || 'Asia/Kolkata'

export function normalizeMobileNumber(value) {
  const input = String(value || '').trim()
  if (!input || input.length > ENQUIRY_FIELD_LIMITS.mobileNumber || !PHONE_CHARACTERS_PATTERN.test(input)) return null

  let digits = input.replace(/\D/g, '')
  if (input.startsWith('00')) digits = digits.slice(2)
  if (digits.length === 10) {
    return /^[6-9]/.test(digits) ? `+91${digits}` : null
  }
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null
  return `+${digits}`
}

function isValidDateOnly(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

export function getEnquiryCalendarDate(now = new Date(), timeZone = ENQUIRY_BUSINESS_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type) => parts.find((value) => value.type === type)?.value
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (!year || !month || !day) throw new RangeError('Unable to calculate the enquiry calendar date.')
  return `${year}-${month}-${day}`
}

export function validateEnquiry(values, today = new Date()) {
  const errors = {}
  const fullName = String(values.fullName || '').trim()
  const mobileNumber = String(values.mobileNumber || '').trim()
  const email = String(values.email || '').trim()
  const interestedPackage = String(values.interestedPackage || '').trim()
  const expectedTravelDate = String(values.expectedTravelDate || '').trim()
  const numberOfTravellers = String(values.numberOfTravellers || '').trim()
  const message = String(values.message || '').trim()

  if (!fullName) errors.fullName = 'Enter your full name.'
  else if (fullName.length > ENQUIRY_FIELD_LIMITS.fullName) errors.fullName = `Use ${ENQUIRY_FIELD_LIMITS.fullName} characters or fewer.`

  if (!mobileNumber) errors.mobileNumber = 'Enter your mobile or WhatsApp number.'
  else if (!normalizeMobileNumber(mobileNumber)) errors.mobileNumber = 'Enter a valid international number, such as +91 98765 43210.'

  if (email && (!EMAIL_PATTERN.test(email) || email.length > ENQUIRY_FIELD_LIMITS.email)) {
    errors.email = 'Enter a valid email address.'
  }
  if (interestedPackage.length > ENQUIRY_FIELD_LIMITS.interestedPackage) {
    errors.interestedPackage = `Use ${ENQUIRY_FIELD_LIMITS.interestedPackage} characters or fewer.`
  }
  if (expectedTravelDate) {
    if (!isValidDateOnly(expectedTravelDate)) {
      errors.expectedTravelDate = 'Enter a valid travel date.'
    } else {
      if (expectedTravelDate < getEnquiryCalendarDate(today)) {
        errors.expectedTravelDate = 'Expected travel date cannot be in the past.'
      }
    }
  }
  const travellerCount = Number(numberOfTravellers)
  if (numberOfTravellers && (!/^\d+$/.test(numberOfTravellers)
    || !Number.isSafeInteger(travellerCount)
    || travellerCount < 1
    || travellerCount > 2147483647)) {
    errors.numberOfTravellers = 'Enter a whole number of travellers greater than zero.'
  }
  if (message.length > ENQUIRY_FIELD_LIMITS.message) {
    errors.message = `Use ${ENQUIRY_FIELD_LIMITS.message} characters or fewer.`
  }

  return errors
}

export function createEnquiryRequest(values, packageIdentity, source, batchSelection = null) {
  const errors = validateEnquiry(values)
  if (Object.keys(errors).length > 0) throw new Error('Correct the enquiry form fields before creating a request.')

  const email = String(values.email || '').trim()
  const interestedPackage = String(values.interestedPackage || '').trim()
  const expectedTravelDate = String(values.expectedTravelDate || '').trim()
  const numberOfTravellers = String(values.numberOfTravellers || '').trim()
  const message = String(values.message || '').trim()

  return {
    fullName: String(values.fullName || '').trim(),
    mobileNumber: normalizeMobileNumber(values.mobileNumber),
    email: email || null,
    interestedPackage: interestedPackage || null,
    expectedTravelDate: batchSelection?.departure_date || expectedTravelDate || null,
    numberOfTravellers: numberOfTravellers ? Number(numberOfTravellers) : null,
    message: message || null,
    packageIdentity: packageIdentity
      ? { id: packageIdentity.id, slug: packageIdentity.slug }
      : null,
    source: VALID_SOURCES.has(source) ? source : 'contact_page',
    ...(batchSelection ? {
      batchSelection: {
        id: batchSelection.id,
        departureDate: batchSelection.departure_date,
        returnDate: batchSelection.return_date,
        effectivePrice: batchSelection.effective_price,
        priceBasis: batchSelection.price_basis || '',
        packageName: batchSelection.package_name,
      },
    } : {}),
  }
}

export class EnquirySubmissionError extends Error {
  constructor(message, { batch = null, status = 0 } = {}) {
    super(message)
    this.name = 'EnquirySubmissionError'
    this.batch = batch
    this.status = status
  }
}

export function createIdempotencyKey() {
  return crypto.randomUUID()
}

function submissionErrorMessage(status) {
  if (status === 400) return 'Please check the enquiry details and security check, then try again.'
  if (status === 409) return 'The selected departure or enquiry reference changed. Review the current details and try again.'
  if (status === 429) return 'Too many attempts. Please wait a little while before trying again.'
  if (status === 503) return 'Enquiry submission is temporarily unavailable. Your details have been kept in the form.'
  return 'Your enquiry could not be confirmed. Check your connection and retry; your details have been kept in the form.'
}

export async function submitEnquiry(request, { idempotencyKey, turnstileToken }) {
  if (!UUID_PATTERN.test(idempotencyKey || '')) {
    throw new EnquirySubmissionError('A valid submission reference is required. Please try again.')
  }

  const { data, error } = await supabase.functions.invoke('submit-customer-enquiry', {
    body: { ...request, turnstileToken },
    headers: { 'Idempotency-Key': idempotencyKey },
  })

  if (error) {
    const status = Number.isInteger(error.context?.status) ? error.context.status : 0
    if (status === 409 && typeof error.context?.json === 'function') {
      try {
        const payload = await error.context.json()
        throw new EnquirySubmissionError(
          submissionErrorMessage(status),
          { batch: payload?.batch || null, status },
        )
      } catch (parseError) {
        if (parseError instanceof EnquirySubmissionError) throw parseError
      }
    }
    throw new EnquirySubmissionError(submissionErrorMessage(status), { status })
  }
  if (data?.accepted !== true || data?.persisted !== true || typeof data?.enquiryReference !== 'string') {
    throw new EnquirySubmissionError('The server did not confirm that your enquiry was safely recorded. Your details have been kept in the form.')
  }
  return data
}
import { supabase } from '../lib/supabase'

