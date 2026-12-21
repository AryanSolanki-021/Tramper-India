import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createCustomerEnquiryHandler,
  DuplicateIdempotencyKeyError,
  getCalendarDateInTimeZone,
  getTrustedClientIpAddress,
  validateEnquiryPayload,
} from './customerEnquiry.ts'

const requestId = 'c36bb7d5-5077-4a46-951a-1e18e1736687'
const packageId = 'e72f03a8-57ba-4db4-b127-02ef066c5936'
const config = {
  allowedOrigins: new Set(['https://tramper.example']),
  rateLimitHmacSecret: 'test-rate-limit-secret-32-characters',
  idempotencyHmacSecret: 'test-idempotency-secret-32-characters',
  turnstileSecretKey: 'test-turnstile-secret',
  businessTimeZone: 'Asia/Kolkata',
}

const validPayload = {
  fullName: 'Synthetic Traveller',
  mobileNumber: '98765 43210',
  email: 'traveller@example.com',
  interestedPackage: 'Synthetic Journey',
  expectedTravelDate: '2099-01-15',
  numberOfTravellers: 2,
  message: 'Synthetic test enquiry',
  packageIdentity: { id: packageId, slug: 'synthetic-journey' },
  source: 'package_detail',
  turnstileToken: 'synthetic-turnstile-token',
}

function createHarness(overrides = {}) {
  const savedRecords = []
  const store = {
    consumeRateLimit: vi.fn(async () => true),
    findByIdempotencyHash: vi.fn(async (keyHash) => {
      const saved = savedRecords.find((record) => record.idempotency_key_hash === keyHash)
      return saved ? { id: requestId, requestFingerprint: saved.request_fingerprint } : null
    }),
    findPublishedPackage: vi.fn(async () => ({
      id: packageId,
      slug: 'synthetic-journey',
      name: 'Verified Synthetic Journey',
    })),
    findUpcomingBatch: vi.fn(async () => null),
    insertEnquiry: vi.fn(async (record) => {
      savedRecords.push(record)
      return { id: requestId }
    }),
    insertEnquiryWithBatch: vi.fn(async (record) => store.insertEnquiry(record)),
    ...overrides.store,
  }
  const dependencies = {
    config,
    createStore: () => store,
    getClientIp: () => '203.0.113.42',
    hmac: async (secret, value) => `${secret}:${value}`,
    verifyTurnstile: vi.fn(async () => true),
    today: () => '2026-12-10',
    ...overrides.dependencies,
  }
  return {
    store,
    savedRecords,
    dependencies,
    handler: createCustomerEnquiryHandler(dependencies),
  }
}

function makeRequest(payload = validPayload, overrides = {}) {
  const headers = new Headers({
    Origin: 'https://tramper.example',
    Referer: 'https://tramper.example/contact',
    'Content-Type': 'application/json',
    'Idempotency-Key': requestId,
    'X-Forwarded-For': '198.51.100.10, 203.0.113.42',
    ...overrides.headers,
  })
  return new Request('https://supabase.example/functions/v1/submit-customer-enquiry', {
    method: overrides.method || 'POST',
    headers,
    body: (overrides.method || 'POST') === 'GET'
      ? undefined
      : overrides.body === undefined ? JSON.stringify(payload) : overrides.body,
  })
}

async function responseBody(response) {
  return response.json()
}

describe('customer enquiry edge handler', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the hosted gateway forwarded client IP and rejects missing or invalid values', () => {
    const request = new Request('https://supabase.example/functions/v1/submit-customer-enquiry', {
      headers: {
        'X-Real-IP': '203.0.113.99',
      },
    })
    expect(getTrustedClientIpAddress(request)).toBeNull()

    const forwardedRequest = new Request('https://supabase.example/functions/v1/submit-customer-enquiry', {
      headers: {
        'X-Forwarded-For': '198.51.100.10, 203.0.113.99',
      },
    })
    expect(getTrustedClientIpAddress(forwardedRequest)).toBe('198.51.100.10')
    expect(getTrustedClientIpAddress(new Request('https://supabase.example', {
      headers: { 'X-Forwarded-For': 'attacker-value, 198.51.100.10' },
    }))).toBeNull()
  })

  it('calculates the calendar date in the configured business timezone', () => {
    const instant = new Date('2026-12-10T18:45:00.000Z')
    expect(getCalendarDateInTimeZone('Asia/Kolkata', instant)).toBe('2026-12-11')
    expect(getCalendarDateInTimeZone('America/Los_Angeles', instant)).toBe('2026-12-10')
  })

  it('validates and stores a normalized enquiry before returning accepted', async () => {
    const { handler, store, savedRecords } = createHarness()
    const response = await handler(makeRequest())

    expect(response.status).toBe(200)
    await expect(responseBody(response)).resolves.toMatchObject({
      accepted: true,
      persisted: true,
      enquiryReference: requestId,
    })
    expect(savedRecords[0]).toMatchObject({
      full_name: 'Synthetic Traveller',
      mobile_number: '+919876543210',
      email: 'traveller@example.com',
      interested_package: 'Verified Synthetic Journey',
      package_id: packageId,
      enquiry_source: 'package_detail',
      source_page: '/contact',
      crm_status: 'pending',
      crm_attempt_count: 0,
    })
    expect(store.insertEnquiry).toHaveBeenCalledTimes(1)
  })

  it('stores server-verified fixed-departure snapshots rather than client-supplied values', async () => {
    const batch = {
      id: 'a7aa1b22-dc23-4d34-a5b6-123456789abc',
      departureDate: '2099-05-10',
      returnDate: '2099-05-20',
      effectivePrice: 24999,
      priceBasis: 'Per person',
      packageName: 'Verified Synthetic Journey',
    }
    const harness = createHarness({
      store: {
        findPublishedPackage: vi.fn(async () => ({
          id: packageId,
          slug: 'synthetic-journey',
          name: 'Verified Synthetic Journey',
          departureType: 'fixed',
          price: 25000,
          priceBasis: 'Per person',
        })),
        findUpcomingBatch: vi.fn(async () => batch),
      },
    })
    const payload = {
      ...validPayload,
      expectedTravelDate: batch.departureDate,
      batchSelection: {
        id: batch.id,
        departureDate: batch.departureDate,
        returnDate: batch.returnDate,
        effectivePrice: batch.effectivePrice,
        priceBasis: batch.priceBasis,
        packageName: batch.packageName,
      },
    }

    const response = await harness.handler(makeRequest(payload))
    expect(response.status).toBe(200)
    expect(harness.savedRecords[0]).toMatchObject({
      selected_batch_id: batch.id,
      departure_type_snapshot: 'fixed',
      departure_date_snapshot: batch.departureDate,
      return_date_snapshot: batch.returnDate,
      effective_price_snapshot: batch.effectivePrice,
      price_basis_snapshot: batch.priceBasis,
      package_name_snapshot: batch.packageName,
      expected_travel_date: batch.departureDate,
    })
  })

  it('requires confirmation again when the server sees changed batch pricing', async () => {
    const harness = createHarness({
      store: {
        findPublishedPackage: vi.fn(async () => ({
          id: packageId,
          slug: 'synthetic-journey',
          name: 'Verified Synthetic Journey',
          departureType: 'fixed',
          price: 25000,
          priceBasis: 'Per person',
        })),
        findUpcomingBatch: vi.fn(async () => ({
          id: 'a7aa1b22-dc23-4d34-a5b6-123456789abc',
          departureDate: '2099-05-10',
          returnDate: '2099-05-20',
          effectivePrice: 25999,
          priceBasis: 'Per person',
          packageName: 'Verified Synthetic Journey',
        })),
      },
    })
    const response = await harness.handler(makeRequest({
      ...validPayload,
      expectedTravelDate: '2099-05-10',
      batchSelection: {
        id: 'a7aa1b22-dc23-4d34-a5b6-123456789abc',
        departureDate: '2099-05-10',
        returnDate: '2099-05-20',
        effectivePrice: 24999,
        priceBasis: 'Per person',
        packageName: 'Verified Synthetic Journey',
      },
    }))

    expect(response.status).toBe(409)
    await expect(responseBody(response)).resolves.toMatchObject({
      error: expect.stringContaining('changed'),
      batch: { effectivePrice: 25999 },
    })
    expect(harness.store.insertEnquiryWithBatch).not.toHaveBeenCalled()
  })

  it('queues automatic sync after storage without making submission depend on the worker', async () => {
    const onEnquiryStored = vi.fn(() => {
      throw new Error('worker unavailable')
    })
    const { handler, store } = createHarness({
      dependencies: { onEnquiryStored },
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await handler(makeRequest())

    expect(response.status).toBe(200)
    await expect(responseBody(response)).resolves.toMatchObject({
      accepted: true,
      persisted: true,
      enquiryReference: requestId,
    })
    expect(store.insertEnquiry).toHaveBeenCalledTimes(1)
    expect(onEnquiryStored).toHaveBeenCalledWith(requestId)
  })

  it('rejects missing required fields, invalid contact details, and past dates', async () => {
    const invalidPayloads = [
      { ...validPayload, fullName: '' },
      { ...validPayload, mobileNumber: '' },
      { ...validPayload, email: 'not-an-email' },
      { ...validPayload, mobileNumber: '12345' },
      { ...validPayload, expectedTravelDate: '2026-12-09' },
      { ...validPayload, numberOfTravellers: 2_147_483_648 },
    ]

    for (const payload of invalidPayloads) {
      const { handler, store } = createHarness()
      const response = await handler(makeRequest(payload))
      expect(response.status).toBe(400)
      expect(store.insertEnquiry).not.toHaveBeenCalled()
    }

    expect(validateEnquiryPayload({ ...validPayload, fullName: '李' }, '2026-12-10').errors).toEqual({})
  })

  it('rejects invalid package identities without storing an enquiry', async () => {
    const { handler, store } = createHarness({
      store: { findPublishedPackage: vi.fn(async () => null) },
    })
    const response = await handler(makeRequest())

    expect(response.status).toBe(400)
    expect(store.findPublishedPackage).toHaveBeenCalledWith(validPayload.packageIdentity)
    expect(store.insertEnquiry).not.toHaveBeenCalled()
  })

  it('returns the original result for an idempotent retry and rejects changed payload reuse', async () => {
    const harness = createHarness()
    const first = await harness.handler(makeRequest())
    const duplicate = await harness.handler(makeRequest({ ...validPayload, source: 'header' }))
    const changed = await harness.handler(makeRequest({ ...validPayload, fullName: 'Another Synthetic Name' }))

    expect(first.status).toBe(200)
    expect(duplicate.status).toBe(200)
    expect(changed.status).toBe(409)
    expect(harness.store.insertEnquiry).toHaveBeenCalledTimes(1)
    expect(harness.store.consumeRateLimit).toHaveBeenCalledTimes(1)
    expect(harness.dependencies.verifyTurnstile).toHaveBeenCalledTimes(1)
  })

  it('creates only one record for concurrent requests with the same key and payload', async () => {
    const harness = createHarness({
      store: {
        insertEnquiry: vi.fn(async (record) => {
          if (harness.savedRecords.some((saved) => saved.idempotency_key_hash === record.idempotency_key_hash)) {
            throw new DuplicateIdempotencyKeyError()
          }
          harness.savedRecords.push(record)
          return { id: requestId }
        }),
      },
    })

    const responses = await Promise.all([
      harness.handler(makeRequest()),
      harness.handler(makeRequest()),
    ])

    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(harness.savedRecords).toHaveLength(1)
    await expect(Promise.all(responses.map(responseBody))).resolves.toEqual([
      { accepted: true, persisted: true, enquiryReference: requestId },
      { accepted: true, persisted: true, enquiryReference: requestId },
    ])
  })

  it('enforces the rate limit before CAPTCHA checks and storage', async () => {
    const { handler, store, dependencies } = createHarness({
      store: { consumeRateLimit: vi.fn(async () => false) },
    })
    const response = await handler(makeRequest())

    expect(response.status).toBe(429)
    expect(dependencies.verifyTurnstile).not.toHaveBeenCalled()
    expect(store.insertEnquiry).not.toHaveBeenCalled()
  })

  it('fails closed when CAPTCHA verification is invalid or unavailable', async () => {
    const invalid = createHarness({
      dependencies: { verifyTurnstile: vi.fn(async () => false) },
    })
    expect((await invalid.handler(makeRequest())).status).toBe(400)
    expect(invalid.store.insertEnquiry).not.toHaveBeenCalled()

    const unavailable = createHarness({
      dependencies: { verifyTurnstile: vi.fn(async () => { throw new Error('network failure') }) },
    })
    expect((await unavailable.handler(makeRequest())).status).toBe(503)
    expect(unavailable.store.insertEnquiry).not.toHaveBeenCalled()
  })

  it('rejects an expired Turnstile token without storing an enquiry', async () => {
    const expired = createHarness({
      dependencies: { verifyTurnstile: vi.fn(async () => false) },
    })
    const response = await expired.handler(makeRequest({
      ...validPayload,
      turnstileToken: 'expired-synthetic-token',
    }))

    expect(response.status).toBe(400)
    expect(expired.dependencies.verifyTurnstile).toHaveBeenCalledWith(
      'expired-synthetic-token',
      config.turnstileSecretKey,
      'tramper.example',
    )
    expect(expired.store.insertEnquiry).not.toHaveBeenCalled()
  })

  it('fails closed when the trusted visitor IP is unavailable', async () => {
    const missingIp = createHarness({
      dependencies: { getClientIp: vi.fn(() => null) },
    })
    const response = await missingIp.handler(makeRequest())

    expect(response.status).toBe(503)
    expect(missingIp.store.consumeRateLimit).not.toHaveBeenCalled()
    expect(missingIp.store.insertEnquiry).not.toHaveBeenCalled()
  })

  it('does not return success when rate-limit or enquiry storage fails', async () => {
    const rateLimitFailure = createHarness({
      store: { consumeRateLimit: vi.fn(async () => { throw new Error('database unavailable') }) },
    })
    expect((await rateLimitFailure.handler(makeRequest())).status).toBe(503)

    const storageFailure = createHarness({
      store: { insertEnquiry: vi.fn(async () => { throw new Error('database unavailable') }) },
    })
    expect((await storageFailure.handler(makeRequest())).status).toBe(503)
  })

  it('handles a storage idempotency race using the stored record', async () => {
    let racedRecord = null
    const store = {
      consumeRateLimit: vi.fn(async () => true),
      findByIdempotencyHash: vi.fn(async (keyHash) => {
        return racedRecord?.idempotency_key_hash === keyHash
          ? { id: requestId, requestFingerprint: racedRecord.request_fingerprint }
          : null
      }),
      findPublishedPackage: vi.fn(async () => null),
      insertEnquiry: vi.fn(async (record) => {
        racedRecord = record
        throw new DuplicateIdempotencyKeyError()
      }),
    }
    const { handler } = createHarness({ store })
    const response = await handler(makeRequest({ ...validPayload, packageIdentity: null, source: 'contact_page' }))
    expect(response.status).toBe(200)
    await expect(responseBody(response)).resolves.toMatchObject({ accepted: true, enquiryReference: requestId })
  })

  it('rejects disallowed origins, non-POST requests, oversized bodies, and unsupported fields', async () => {
    const { handler } = createHarness()
    expect((await handler(makeRequest(validPayload, { headers: { Origin: 'https://attacker.example' } }))).status).toBe(403)
    expect((await handler(makeRequest(validPayload, { method: 'GET' }))).status).toBe(405)
    expect((await handler(makeRequest(validPayload, { body: 'x'.repeat(16_385) }))).status).toBe(413)
    expect((await handler(makeRequest({ ...validPayload, crm_status: 'synced' }))).status).toBe(400)
    expect((await handler(makeRequest(validPayload, {
      headers: { 'Content-Type': 'application/json' },
      body: new Uint8Array([0x7b, 0x22, 0x66, 0x75, 0x6c, 0x6c, 0x4e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0xff, 0x7d]),
    }))).status).toBe(400)
  })
})
