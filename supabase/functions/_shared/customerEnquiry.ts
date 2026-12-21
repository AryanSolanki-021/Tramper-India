export const MAX_REQUEST_BYTES = 16_384
export const ENQUIRY_SOURCES = new Set(['header', 'home_enquiry', 'package_detail', 'contact_page'])

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const PHONE_CHARACTERS_PATTERN = /^\+?[\d\s().-]+$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PACKAGE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const REQUEST_KEYS = new Set([
  'fullName',
  'mobileNumber',
  'email',
  'interestedPackage',
  'expectedTravelDate',
  'numberOfTravellers',
  'message',
  'packageIdentity',
  'batchSelection',
  'source',
  'turnstileToken',
])

export type PackageIdentity = { id: string; slug: string }

export type BatchSelection = {
  id: string
  departureDate: string
  returnDate: string
  effectivePrice: number | null
  priceBasis: string
  packageName: string
}

export type NormalizedEnquiry = {
  fullName: string
  mobileNumber: string
  email: string | null
  interestedPackage: string | null
  expectedTravelDate: string | null
  numberOfTravellers: number | null
  message: string | null
  packageIdentity: PackageIdentity | null
  batchSelection: BatchSelection | null
  source: string
  turnstileToken: string
}

export type StoredEnquiry = {
  id: string
  requestFingerprint: string
}

export type VerifiedPackage = {
  id: string
  slug: string
  name: string
  departureType?: 'flexible' | 'fixed'
  price?: number | null
  priceBasis?: string | null
}

export type VerifiedBatch = {
  id: string
  departureDate: string
  returnDate: string
  effectivePrice: number | null
  priceBasis: string | null
  packageName: string
}

export type EnquiryRecord = {
  full_name: string
  mobile_number: string
  email: string | null
  interested_package: string | null
  package_id: string | null
  selected_batch_id: string | null
  departure_type_snapshot: 'flexible' | 'fixed' | null
  departure_date_snapshot: string | null
  return_date_snapshot: string | null
  effective_price_snapshot: number | null
  price_basis_snapshot: string | null
  package_name_snapshot: string | null
  expected_travel_date: string | null
  number_of_travellers: number | null
  message: string | null
  enquiry_source: string
  source_page: string | null
  crm_status: 'pending'
  crm_attempt_count: 0
  idempotency_key_hash: string
  request_fingerprint: string
}

export interface EnquiryStore {
  consumeRateLimit(ipHash: string): Promise<boolean>
  findByIdempotencyHash(keyHash: string): Promise<StoredEnquiry | null>
  findPublishedPackage(identity: PackageIdentity): Promise<VerifiedPackage | null>
  findUpcomingBatch(identity: PackageIdentity, batchId: string, today: string): Promise<VerifiedBatch | null>
  insertEnquiry(record: EnquiryRecord): Promise<{ id: string }>
  insertEnquiryWithBatch(record: EnquiryRecord, selection: BatchSelection | null, identity: PackageIdentity | null): Promise<
    { id: string } | { batchChanged: VerifiedBatch } | { batchUnavailable: true }
  >
}

export class BatchConfirmationChangedError extends Error {
  readonly batch: VerifiedBatch

  constructor(batch: VerifiedBatch) {
    super('The selected departure details changed before the enquiry was stored.')
    this.name = 'BatchConfirmationChangedError'
    this.batch = batch
  }
}

export class DuplicateIdempotencyKeyError extends Error {
  constructor() {
    super('Idempotency key already exists.')
    this.name = 'DuplicateIdempotencyKeyError'
  }
}

export type EnquiryHandlerConfig = {
  allowedOrigins: ReadonlySet<string>
  rateLimitHmacSecret: string
  idempotencyHmacSecret: string
  turnstileSecretKey: string
  businessTimeZone: string
}

export type EnquiryHandlerDependencies = {
  config: EnquiryHandlerConfig
  createStore: () => EnquiryStore
  getClientIp: (request: Request) => string | null
  hmac: (secret: string, value: string) => Promise<string>
  verifyTurnstile: (token: string, secret: string, hostname: string) => Promise<boolean>
  onEnquiryStored?: (enquiryId: string) => void
  today?: () => string
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  origin: string | null,
  allowedOrigins: ReadonlySet<string>,
) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Vary': 'Origin',
  })
  if (origin && allowedOrigins.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    headers.set('Access-Control-Allow-Headers', 'authorization, apikey, x-client-info, content-type, idempotency-key')
    headers.set('Access-Control-Max-Age', '600')
  }
  return new Response(JSON.stringify(body), { status, headers })
}

async function readBoundedJson(request: Request): Promise<
  { value: unknown; error?: never } | { error: 'too_large' | 'invalid_json'; value?: never }
> {
  const contentLength = request.headers.get('content-length')
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_REQUEST_BYTES) {
    return { error: 'too_large' as const }
  }
  if (!request.body) return { error: 'invalid_json' as const }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel()
        return { error: 'too_large' as const }
      }
      chunks.push(value)
    }
  } catch {
    return { error: 'invalid_json' as const }
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown }
  } catch (error) {
    if (error instanceof SyntaxError) return { error: 'invalid_json' as const }
    return { error: 'invalid_json' as const }
  }
}

function normalizedOptionalText(value: unknown, maximum: number, field: string, errors: Record<string, string>) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    errors[field] = 'Invalid value.'
    return null
  }
  const normalized = value.trim()
  if (normalized.length > maximum) errors[field] = 'Value is too long.'
  return normalized || null
}

export function normalizeInternationalPhone(value: unknown) {
  if (typeof value !== 'string') return null
  const input = value.trim()
  if (!input || input.length > 32 || !PHONE_CHARACTERS_PATTERN.test(input)) return null

  let digits = input.replace(/\D/g, '')
  if (input.startsWith('00')) digits = digits.slice(2)
  if (digits.length === 10) return /^[6-9]/.test(digits) ? `+91${digits}` : null
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null
  return `+${digits}`
}

function validDate(value: string, today: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
    && value >= today
}

export function getCalendarDateInTimeZone(timeZone: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type: string) => parts.find((value) => value.type === type)?.value
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (!year || !month || !day) throw new RangeError('Unable to calculate the business calendar date.')
  return `${year}-${month}-${day}`
}

export function validateEnquiryPayload(
  input: unknown,
  today = new Date().toISOString().slice(0, 10),
): { value: NormalizedEnquiry | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { value: null, errors: { request: 'A JSON object is required.' } }
  }
  const body = input as Record<string, unknown>
  if (Object.keys(body).some((key) => !REQUEST_KEYS.has(key))) {
    return { value: null, errors: { request: 'The request contains unsupported fields.' } }
  }

  const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : ''
  if (!fullName) errors.fullName = 'Full name is required.'
  else if (fullName.length > 120) errors.fullName = 'Full name is too long.'

  const mobileNumber = normalizeInternationalPhone(body.mobileNumber)
  if (!mobileNumber) errors.mobileNumber = 'A valid mobile number is required.'

  const email = normalizedOptionalText(body.email, 254, 'email', errors)
  if (email && !EMAIL_PATTERN.test(email)) errors.email = 'Email address is invalid.'

  const interestedPackage = normalizedOptionalText(body.interestedPackage, 160, 'interestedPackage', errors)
  const message = normalizedOptionalText(body.message, 1500, 'message', errors)

  let expectedTravelDate: string | null = null
  if (body.expectedTravelDate !== undefined && body.expectedTravelDate !== null && body.expectedTravelDate !== '') {
    if (typeof body.expectedTravelDate !== 'string' || !validDate(body.expectedTravelDate, today)) {
      errors.expectedTravelDate = 'Expected travel date must be a valid date that is not in the past.'
    } else {
      expectedTravelDate = body.expectedTravelDate
    }
  }

  let numberOfTravellers: number | null = null
  if (body.numberOfTravellers !== undefined && body.numberOfTravellers !== null && body.numberOfTravellers !== '') {
    if (typeof body.numberOfTravellers !== 'number'
      || !Number.isSafeInteger(body.numberOfTravellers)
      || body.numberOfTravellers < 1
      || body.numberOfTravellers > 2_147_483_647) {
      errors.numberOfTravellers = 'Number of travellers must be a positive whole number.'
    } else {
      numberOfTravellers = body.numberOfTravellers
    }
  }

  let packageIdentity: PackageIdentity | null = null
  if (body.packageIdentity !== undefined && body.packageIdentity !== null) {
    if (typeof body.packageIdentity !== 'object' || Array.isArray(body.packageIdentity)) {
      errors.packageIdentity = 'Package selection is invalid.'
    } else {
      const identity = body.packageIdentity as Record<string, unknown>
      if (Object.keys(identity).some((key) => key !== 'id' && key !== 'slug')
        || typeof identity.id !== 'string'
        || !UUID_PATTERN.test(identity.id)
        || typeof identity.slug !== 'string'
        || identity.slug.length > 160
        || !PACKAGE_SLUG_PATTERN.test(identity.slug)) {
        errors.packageIdentity = 'Package selection is invalid.'
      } else {
        packageIdentity = { id: identity.id, slug: identity.slug }
      }
    }
  }

  let batchSelection: BatchSelection | null = null
  if (body.batchSelection !== undefined && body.batchSelection !== null) {
    if (typeof body.batchSelection !== 'object' || Array.isArray(body.batchSelection)) {
      errors.batchSelection = 'Departure selection is invalid.'
    } else {
      const batch = body.batchSelection as Record<string, unknown>
      const validPrice = batch.effectivePrice === null
        || (typeof batch.effectivePrice === 'number' && Number.isFinite(batch.effectivePrice) && batch.effectivePrice >= 0)
      if (Object.keys(batch).some((key) => !['id', 'departureDate', 'returnDate', 'effectivePrice', 'priceBasis', 'packageName'].includes(key))
        || typeof batch.id !== 'string'
        || !UUID_PATTERN.test(batch.id)
        || typeof batch.departureDate !== 'string'
        || !validDate(batch.departureDate, '0000-01-01')
        || typeof batch.returnDate !== 'string'
        || !validDate(batch.returnDate, batch.departureDate)
        || !validPrice
        || typeof batch.priceBasis !== 'string'
        || batch.priceBasis.length > 80
        || typeof batch.packageName !== 'string'
        || batch.packageName.length > 160) {
        errors.batchSelection = 'Departure selection is invalid.'
      } else {
        batchSelection = {
          id: batch.id,
          departureDate: batch.departureDate,
          returnDate: batch.returnDate,
          effectivePrice: batch.effectivePrice,
          priceBasis: batch.priceBasis,
          packageName: batch.packageName,
        }
      }
    }
    if (!packageIdentity) errors.batchSelection = 'A verified package is required for a departure selection.'
  }

  if (typeof body.source !== 'string' || !ENQUIRY_SOURCES.has(body.source)) {
    errors.source = 'Enquiry source is invalid.'
  } else if (body.source === 'package_detail' && !packageIdentity) {
    errors.packageIdentity = 'A verified package is required for package enquiries.'
  }

  const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : ''
  if (!turnstileToken || turnstileToken.length > 2048) {
    errors.turnstileToken = 'Security verification is required.'
  }

  if (Object.keys(errors).length > 0) return { value: null, errors }
  return {
    value: {
      fullName,
      mobileNumber: mobileNumber as string,
      email,
      interestedPackage,
      expectedTravelDate,
      numberOfTravellers,
      message,
      packageIdentity,
      batchSelection,
      source: body.source as string,
      turnstileToken,
    },
    errors,
  }
}

function parseAllowedOrigin(value: string | null) {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.origin !== value || (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname))) return null
    return url.origin
  } catch {
    return null
  }
}

function getSourcePage(request: Request, origin: string, allowedOrigins: ReadonlySet<string>) {
  const referer = request.headers.get('referer')
  if (!referer) return null
  try {
    const url = new URL(referer)
    if (!allowedOrigins.has(url.origin) || url.origin !== origin) return null
    const path = url.pathname
    return path.length <= 200 && /^\/[A-Za-z0-9_./-]*$/.test(path) ? path : null
  } catch {
    return null
  }
}

function sameFingerprint(left: string, right: string) {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return difference === 0
}

function acceptedResponse(enquiryId: string, origin: string, allowedOrigins: ReadonlySet<string>) {
  return jsonResponse({
    accepted: true,
    persisted: true,
    enquiryReference: enquiryId,
  }, 200, origin, allowedOrigins)
}

export function createCustomerEnquiryHandler(dependencies: EnquiryHandlerDependencies) {
  const { config } = dependencies
  return async function handleCustomerEnquiry(request: Request) {
    const originHeader = request.headers.get('origin')
    const origin = parseAllowedOrigin(originHeader)

    if (config.allowedOrigins.size === 0) {
      return jsonResponse({ error: 'Enquiry submission is not configured.' }, 503, null, config.allowedOrigins)
    }

    if (request.method === 'OPTIONS') {
      if (!origin || !config.allowedOrigins.has(origin)) {
        return jsonResponse({ error: 'Origin not allowed.' }, 403, null, config.allowedOrigins)
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type, idempotency-key',
          'Access-Control-Max-Age': '600',
          'Vary': 'Origin',
        },
      })
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed.' }, 405, origin, config.allowedOrigins)
    }
    if (!origin || !config.allowedOrigins.has(origin)) {
      return jsonResponse({ error: 'Origin not allowed.' }, 403, null, config.allowedOrigins)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      return jsonResponse({ error: 'Content-Type must be application/json.' }, 415, origin, config.allowedOrigins)
    }
    if (config.rateLimitHmacSecret.length < 32
      || config.idempotencyHmacSecret.length < 32
      || !config.turnstileSecretKey) {
      return jsonResponse({ error: 'Enquiry submission is not configured.' }, 503, origin, config.allowedOrigins)
    }

    const parsedBody = await readBoundedJson(request)
    if (parsedBody.error === 'too_large') {
      return jsonResponse({ error: 'Request is too large.' }, 413, origin, config.allowedOrigins)
    }
    if (parsedBody.error || !('value' in parsedBody)) {
      return jsonResponse({ error: 'A valid JSON request body is required.' }, 400, origin, config.allowedOrigins)
    }

    let today: string
    try {
      today = dependencies.today?.() || getCalendarDateInTimeZone(config.businessTimeZone || 'Asia/Kolkata')
    } catch (error) {
      if (error instanceof RangeError) {
        return jsonResponse({ error: 'Enquiry submission is not configured.' }, 503, origin, config.allowedOrigins)
      }
      throw error
    }
    const validation = validateEnquiryPayload(parsedBody.value, today)
    if (!validation.value) {
      return jsonResponse({ error: 'Please check the enquiry details and try again.' }, 400, origin, config.allowedOrigins)
    }

    const idempotencyKey = request.headers.get('idempotency-key') || ''
    if (!UUID_PATTERN.test(idempotencyKey)) {
      return jsonResponse({ error: 'A valid idempotency key is required.' }, 400, origin, config.allowedOrigins)
    }
    const sourcePage = getSourcePage(request, origin, config.allowedOrigins)
    const enquiry = validation.value
    let store: EnquiryStore | null = null
    let idempotencyKeyHash = ''
    let requestFingerprint = ''
    try {
      store = dependencies.createStore()
      idempotencyKeyHash = await dependencies.hmac(
        config.idempotencyHmacSecret,
        `idempotency-key:${idempotencyKey.toLowerCase()}`,
      )
      requestFingerprint = await dependencies.hmac(
        config.idempotencyHmacSecret,
        `request-fingerprint:${JSON.stringify({
          fullName: enquiry.fullName,
          mobileNumber: enquiry.mobileNumber,
          email: enquiry.email,
          interestedPackage: enquiry.interestedPackage,
          expectedTravelDate: enquiry.expectedTravelDate,
          numberOfTravellers: enquiry.numberOfTravellers,
          message: enquiry.message,
          packageIdentity: enquiry.packageIdentity,
          batchId: enquiry.batchSelection?.id || null,
        })}`,
      )

      const existing = await store.findByIdempotencyHash(idempotencyKeyHash)
      if (existing) {
        if (!sameFingerprint(existing.requestFingerprint, requestFingerprint)) {
          return jsonResponse({ error: 'This idempotency key was already used for a different enquiry.' }, 409, origin, config.allowedOrigins)
        }
        return acceptedResponse(existing.id, origin, config.allowedOrigins)
      }

      const clientIp = dependencies.getClientIp(request)
      if (!clientIp) {
        return jsonResponse({ error: 'Unable to apply abuse protection.' }, 503, origin, config.allowedOrigins)
      }
      const ipHash = await dependencies.hmac(config.rateLimitHmacSecret, `rate-limit-ip:${clientIp}`)
      if (!await store.consumeRateLimit(ipHash)) {
        return jsonResponse({ error: 'Too many enquiry attempts. Please try again later.' }, 429, origin, config.allowedOrigins)
      }
    } catch {
      return jsonResponse({ error: 'Enquiry storage is temporarily unavailable.' }, 503, origin, config.allowedOrigins)
    }
    if (!store) {
      return jsonResponse({ error: 'Enquiry storage is temporarily unavailable.' }, 503, origin, config.allowedOrigins)
    }
    const activeStore = store

    let verified = false
    try {
      const hostname = new URL(origin).hostname
      verified = await dependencies.verifyTurnstile(enquiry.turnstileToken, config.turnstileSecretKey, hostname)
    } catch {
      return jsonResponse({ error: 'Security verification is temporarily unavailable.' }, 503, origin, config.allowedOrigins)
    }
    if (!verified) {
      return jsonResponse({ error: 'Security verification could not be completed.' }, 400, origin, config.allowedOrigins)
    }

    try {
      let verifiedPackage: VerifiedPackage | null = null
      let verifiedBatch: VerifiedBatch | null = null
      if (enquiry.packageIdentity) {
        verifiedPackage = await activeStore.findPublishedPackage(enquiry.packageIdentity)
        if (!verifiedPackage) {
          return jsonResponse({ error: 'The selected package is unavailable. Please choose another package.' }, 400, origin, config.allowedOrigins)
        }
        const departureType = verifiedPackage.departureType || 'flexible'
        if (enquiry.batchSelection && departureType !== 'fixed') {
          return jsonResponse({ error: 'The selected package does not offer fixed departures.' }, 400, origin, config.allowedOrigins)
        }
        if (enquiry.batchSelection) {
          verifiedBatch = await activeStore.findUpcomingBatch(
            enquiry.packageIdentity,
            enquiry.batchSelection.id,
            today,
          )
          if (!verifiedBatch) {
            return jsonResponse({ error: 'The selected departure is no longer available. Choose a current departure.' }, 409, origin, config.allowedOrigins)
          }
          if (verifiedBatch.departureDate !== enquiry.batchSelection.departureDate
            || verifiedBatch.returnDate !== enquiry.batchSelection.returnDate
            || verifiedBatch.effectivePrice !== enquiry.batchSelection.effectivePrice
            || (verifiedBatch.priceBasis || '') !== enquiry.batchSelection.priceBasis
            || verifiedBatch.packageName !== enquiry.batchSelection.packageName) {
            return jsonResponse({
              error: 'The selected departure changed. Review the current dates and price, then confirm again.',
              batch: verifiedBatch,
            }, 409, origin, config.allowedOrigins)
          }
        }
      }

      const record: EnquiryRecord = {
        full_name: enquiry.fullName,
        mobile_number: enquiry.mobileNumber,
        email: enquiry.email,
        interested_package: verifiedPackage?.name || enquiry.interestedPackage,
        package_id: verifiedPackage?.id || null,
        selected_batch_id: verifiedBatch?.id || null,
        departure_type_snapshot: verifiedPackage ? verifiedPackage.departureType || 'flexible' : null,
        departure_date_snapshot: verifiedBatch?.departureDate || null,
        return_date_snapshot: verifiedBatch?.returnDate || null,
        effective_price_snapshot: verifiedBatch?.effectivePrice ?? null,
        price_basis_snapshot: verifiedBatch?.priceBasis || verifiedPackage?.priceBasis || null,
        package_name_snapshot: verifiedPackage?.name || enquiry.interestedPackage,
        expected_travel_date: verifiedBatch?.departureDate || enquiry.expectedTravelDate,
        number_of_travellers: enquiry.numberOfTravellers,
        message: enquiry.message,
        enquiry_source: enquiry.source,
        source_page: sourcePage,
        crm_status: 'pending',
        crm_attempt_count: 0,
        idempotency_key_hash: idempotencyKeyHash,
        request_fingerprint: requestFingerprint,
      }
      const result = await activeStore.insertEnquiryWithBatch(record, enquiry.batchSelection, enquiry.packageIdentity)
      if ('batchChanged' in result) {
        return jsonResponse({
          error: 'The selected departure changed. Review the current dates and price, then confirm again.',
          batch: result.batchChanged,
        }, 409, origin, config.allowedOrigins)
      }
      if ('batchUnavailable' in result) {
        return jsonResponse({ error: 'The selected departure is no longer available. Choose a current departure.' }, 409, origin, config.allowedOrigins)
      }
      const saved = result
      try {
        dependencies.onEnquiryStored?.(saved.id)
      } catch {
        console.error('Automatic Zoho sync trigger could not be queued.')
      }
      return acceptedResponse(saved.id, origin, config.allowedOrigins)
    } catch (error) {
      if (error instanceof BatchConfirmationChangedError) {
        return jsonResponse({
          error: error.message,
          batch: error.batch,
        }, 409, origin, config.allowedOrigins)
      }
      if (error instanceof DuplicateIdempotencyKeyError) {
        try {
          const existing = await activeStore.findByIdempotencyHash(idempotencyKeyHash)
          if (existing && sameFingerprint(existing.requestFingerprint, requestFingerprint)) {
            return acceptedResponse(existing.id, origin, config.allowedOrigins)
          }
          return jsonResponse({ error: 'This idempotency key was already used for a different enquiry.' }, 409, origin, config.allowedOrigins)
        } catch {
          return jsonResponse({ error: 'Enquiry storage is temporarily unavailable.' }, 503, origin, config.allowedOrigins)
        }
      }
      return jsonResponse({ error: 'Enquiry storage is temporarily unavailable.' }, 503, origin, config.allowedOrigins)
    }
  }
}

export function parseAllowedOrigins(value: string | undefined) {
  const entries = (value || '').split(',').map((entry) => entry.trim()).filter(Boolean)
  const origins = new Set<string>()
  for (const entry of entries) {
    const origin = parseAllowedOrigin(entry)
    if (!origin) throw new Error('ENQUIRY_ALLOWED_ORIGINS contains an invalid origin.')
    origins.add(origin)
  }
  return origins
}

function validIpAddress(value: string | null) {
  if (!value) return null
  const address = value.trim()
  const octets = address.split('.')
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) {
    return octets.map((octet) => String(Number(octet))).join('.')
  }
  if (!address.includes(':') || !/^[0-9a-fA-F:]+$/.test(address)) return null
  try {
    new URL(`http://[${address}]/`)
    return address.toLowerCase()
  } catch {
    return null
  }
}

export function getTrustedClientIpAddress(request: Request) {
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (!forwardedFor) return null
  return validIpAddress(forwardedFor.split(',')[0]?.trim() || null)
}
