import { beforeEach, describe, expect, it, vi } from 'vitest'

const { functionsMock } = vi.hoisted(() => ({
  functionsMock: { invoke: vi.fn() },
}))

vi.mock('../lib/supabase', () => ({ supabase: { functions: functionsMock } }))

import {
  createIdempotencyKey,
  createEnquiryRequest,
  getEnquiryCalendarDate,
  EnquirySubmissionError,
  normalizeMobileNumber,
  submitEnquiry,
  validateEnquiry,
} from './enquiryService'

const validValues = {
  fullName: 'Alex Example',
  mobileNumber: '98765 43210',
  email: 'alex@example.com',
  interestedPackage: 'Himalayan Escape',
  expectedTravelDate: '2099-01-15',
  numberOfTravellers: '2',
  message: 'Please share the itinerary.',
}

describe('enquiry service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('normalizes Indian and international phone numbers without overvalidating names', () => {
    expect(normalizeMobileNumber('98765 43210')).toBe('+919876543210')
    expect(normalizeMobileNumber('+1 (415) 555-2671')).toBe('+14155552671')
    expect(normalizeMobileNumber('12345')).toBeNull()
    expect(validateEnquiry({ ...validValues, fullName: '李' })).toEqual({})
  })

  it('validates required fields, optional email, date, traveller count, and text limits', () => {
    expect(validateEnquiry({
      ...validValues,
      fullName: ' ',
      mobileNumber: 'not a phone',
      email: 'not-an-email',
      expectedTravelDate: '2020-02-31',
      numberOfTravellers: '0',
    })).toMatchObject({
      fullName: expect.any(String),
      mobileNumber: expect.any(String),
      email: expect.any(String),
      expectedTravelDate: expect.any(String),
      numberOfTravellers: expect.any(String),
    })
    expect(validateEnquiry({ ...validValues, email: '' })).toEqual({})
    expect(validateEnquiry({ ...validValues, expectedTravelDate: '2027-01-14' }, new Date('2027-01-14T20:00:00.000Z')))
      .toHaveProperty('expectedTravelDate')
    expect(validateEnquiry({ ...validValues, numberOfTravellers: '9'.repeat(30) }))
      .toHaveProperty('numberOfTravellers')
    expect(validateEnquiry({ ...validValues, message: 'x'.repeat(1501) })).toHaveProperty('message')
  })

  it('uses the business timezone for current-date validation and the date input minimum', () => {
    const afterMidnightInIndia = new Date('2026-12-10T18:45:00.000Z')
    expect(getEnquiryCalendarDate(afterMidnightInIndia, 'Asia/Kolkata')).toBe('2026-12-11')
    expect(validateEnquiry({
      ...validValues,
      expectedTravelDate: '2026-12-10',
    }, afterMidnightInIndia)).toHaveProperty('expectedTravelDate')
  })

  it('builds the submission request with all fields and verified package identity', () => {
    expect(createEnquiryRequest(validValues, { id: 'package-1', slug: 'himalayan-escape' }, 'package_detail'))
      .toEqual({
        fullName: 'Alex Example',
        mobileNumber: '+919876543210',
        email: 'alex@example.com',
        interestedPackage: 'Himalayan Escape',
        expectedTravelDate: '2099-01-15',
        numberOfTravellers: 2,
        message: 'Please share the itinerary.',
        packageIdentity: { id: 'package-1', slug: 'himalayan-escape' },
        source: 'package_detail',
      })
    expect(createEnquiryRequest({ ...validValues, email: '', interestedPackage: '', expectedTravelDate: '', numberOfTravellers: '', message: '' }, null, 'invalid'))
      .toMatchObject({
        email: null,
        interestedPackage: null,
        expectedTravelDate: null,
        numberOfTravellers: null,
        message: null,
        packageIdentity: null,
        source: 'contact_page',
      })
  })

  it('includes selected departure snapshots and adopts the server-updated batch on conflict', async () => {
    const packageIdentity = { id: 'package-1', slug: 'himalayan-escape', name: 'Himalayan Escape' }
    const batch = {
      id: 'batch-1',
      departure_date: '2099-05-10',
      return_date: '2099-05-20',
      price_override: 24999,
      price_basis: 'Per person',
      package_name: 'Himalayan Escape',
    }
    expect(createEnquiryRequest(validValues, packageIdentity, 'package_detail', {
      ...batch,
      effective_price: 24999,
    })).toMatchObject({
      expectedTravelDate: '2099-05-10',
      batchSelection: {
        id: 'batch-1',
        departureDate: '2099-05-10',
        effectivePrice: 24999,
        packageName: 'Himalayan Escape',
      },
    })

    functionsMock.invoke.mockResolvedValue({
      data: null,
      error: {
        context: {
          status: 409,
          json: async () => ({
            batch: {
              id: 'batch-1',
              departureDate: '2099-05-11',
              returnDate: '2099-05-21',
              effectivePrice: 25999,
            },
          }),
        },
      },
    })
    await expect(submitEnquiry(validValues, {
      idempotencyKey: 'c36bb7d5-5077-4a46-951a-1e18e1736687',
      turnstileToken: 'challenge-token',
    })).rejects.toMatchObject({
      status: 409,
      batch: {
        id: 'batch-1',
        departureDate: '2099-05-11',
        effectivePrice: 25999,
      },
    })
  })

  it('submits the request with its idempotency key and Turnstile token', async () => {
    const response = { accepted: true, persisted: true, enquiryReference: 'enquiry-id' }
    functionsMock.invoke.mockResolvedValue({ data: response, error: null })
    await expect(submitEnquiry(validValues, {
      idempotencyKey: 'c36bb7d5-5077-4a46-951a-1e18e1736687',
      turnstileToken: 'challenge-token',
    })).resolves.toEqual(response)
    expect(functionsMock.invoke).toHaveBeenCalledWith('submit-customer-enquiry', {
      body: { ...validValues, turnstileToken: 'challenge-token' },
      headers: { 'Idempotency-Key': 'c36bb7d5-5077-4a46-951a-1e18e1736687' },
    })
  })

  it('rejects network failures and success-shaped responses without durable confirmation', async () => {
    functionsMock.invoke.mockResolvedValue({ data: null, error: { context: { status: 503 } } })
    await expect(submitEnquiry(validValues, {})).rejects.toThrow(EnquirySubmissionError)

    functionsMock.invoke.mockResolvedValue({ data: { accepted: true }, error: null })
    await expect(submitEnquiry(validValues, {
      idempotencyKey: 'c36bb7d5-5077-4a46-951a-1e18e1736687',
      turnstileToken: 'challenge-token',
    })).rejects.toThrow(/safely recorded/)
  })

  it('does not send requests with an invalid idempotency key', async () => {
    await expect(submitEnquiry(validValues, {
      idempotencyKey: 'not-a-uuid',
      turnstileToken: 'challenge-token',
    })).rejects.toThrow(/valid submission reference/)
    expect(functionsMock.invoke).not.toHaveBeenCalled()
  })

  it('creates a UUID idempotency key', () => {
    expect(createIdempotencyKey()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  })
})
