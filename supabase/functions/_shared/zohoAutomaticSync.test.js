import { describe, expect, it, vi } from 'vitest'
import {
  createZohoAutomaticSyncHandler,
  ZohoSyncError,
} from './zohoSync.ts'

const ID = '9f123795-e087-4e78-8719-bd019acc548b'
const AUTO_SECRET = 'automatic-sync-test-secret-with-at-least-32-characters'
const BOUNDARY = '2026-12-18T00:00:00.000Z'

function makeEnquiry(overrides = {}) {
  return {
    id: ID,
    full_name: 'Synthetic Traveller',
    mobile_number: '+919876543210',
    email: 'traveller@example.test',
    interested_package: 'Synthetic Journey',
    expected_travel_date: '2099-01-15',
    number_of_travellers: 2,
    message: 'Synthetic automatic sync test.',
    enquiry_source: 'contact_page',
    created_at: '2026-12-18T00:01:00.000Z',
    crm_attempt_count: 0,
    ...overrides,
  }
}

function makeZoho(overrides = {}) {
  return {
    refreshAccessToken: vi.fn(async () => 'private-test-token'),
    getLeadLayouts: vi.fn(async () => [{
      id: 'layout-test',
      status: 'active',
      sections: [{
        fields: [
          { api_name: 'Last_Name', required: true },
          { api_name: 'First_Name', required: false },
          { api_name: 'Mobile', required: true },
          { api_name: 'Email', required: false },
          { api_name: 'Description', required: false },
          { api_name: 'Lead_Source', required: false, pick_list_values: ['Website'] },
          { api_name: 'Lead_Status', required: false, pick_list_values: ['Not Contacted'] },
          { api_name: 'Company', required: false },
        ],
      }],
    }]),
    getLeadLayout: vi.fn(),
    getLeadFields: vi.fn(async () => [
      { api_name: 'Last_Name', system_mandatory: true, operation_type: { api_create: true } },
      { api_name: 'First_Name', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Mobile', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Email', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Description', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Lead_Source', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Lead_Status', system_mandatory: false, operation_type: { api_create: true } },
      { api_name: 'Company', system_mandatory: false, operation_type: { api_create: true } },
    ]),
    createLead: vi.fn(async () => '5712345678901234567'),
    ...overrides,
  }
}

function makeHarness(overrides = {}) {
  const enquiry = makeEnquiry()
  const store = {
    getAutomaticSyncBoundary: vi.fn(async () => BOUNDARY),
    getPendingEnquiries: vi.fn(async () => [enquiry]),
    claimPending: vi.fn(async () => [enquiry]),
    markCreationStarted: vi.fn(async () => true),
    markSynced: vi.fn(async () => true),
    markFailed: vi.fn(async () => true),
    ...overrides.store,
  }
  const zoho = makeZoho(overrides.zoho)
  const handler = createZohoAutomaticSyncHandler({
    config: {
      invocationSecret: AUTO_SECRET,
      allowedEnquiryIds: new Set(),
      leadsLayoutId: 'layout-test',
    },
    automaticInvocationSecret: AUTO_SECRET,
    store,
    zoho,
    now: () => Date.parse(BOUNDARY),
    random: () => 0.5,
  })
  return { handler, store, zoho, enquiry }
}

function makeRequest(body, token = AUTO_SECRET) {
  return new Request('https://sync.example.test', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

describe('automatic Zoho enquiry synchronization', () => {
  it('syncs only the explicitly triggered new enquiry using the activation boundary', async () => {
    const { handler, store, zoho } = makeHarness()

    const response = await handler(makeRequest({ mode: 'trigger', enquiryId: ID }))
    const payload = await response.json()

    expect(payload).toMatchObject({ accepted: true, mode: 'automatic_trigger', claimed: 1, synced: 1 })
    expect(store.claimPending).toHaveBeenCalledWith(expect.objectContaining({
      enquiryIds: [ID],
      createdAfter: BOUNDARY,
      limit: 1,
    }))
    expect(zoho.createLead).toHaveBeenCalledTimes(1)
    expect(store.markSynced).toHaveBeenCalledWith(expect.objectContaining({ enquiryId: ID }))
  })

  it('schedules a retry when Zoho definitively rate-limits Lead creation', async () => {
    const { handler, store } = makeHarness({
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_rate_limited', false)
        }),
      },
    })

    const response = await handler(makeRequest({ mode: 'trigger', enquiryId: ID }))
    const payload = await response.json()

    expect(payload).toMatchObject({ accepted: true, retrying: 1, synced: 0 })
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      enquiryId: ID,
      errorCode: 'zoho_rate_limited',
      permanent: false,
      nextAttemptAt: expect.any(String),
    }))
  })

  it('recovers a rate-limited enquiry and creates only one Lead on retry', async () => {
    let state = 'pending'
    let attemptCount = 0
    let successfulLeads = 0
    const createLead = vi.fn(async () => {
      if (createLead.mock.calls.length === 1) {
        throw new ZohoSyncError('zoho_rate_limited', false)
      }
      successfulLeads += 1
      return '5712345678901234567'
    })
    const { handler, store } = makeHarness({
      store: {
        claimPending: vi.fn(async () => {
          if (state !== 'pending') return []
          state = 'claimed'
          attemptCount += 1
          return [makeEnquiry({ crm_attempt_count: attemptCount })]
        }),
        markFailed: vi.fn(async () => {
          state = 'pending'
          return true
        }),
        markSynced: vi.fn(async () => {
          state = 'synced'
          return true
        }),
      },
      zoho: { createLead },
    })

    const initial = await handler(makeRequest({ mode: 'trigger', enquiryId: ID }))
    expect(await initial.json()).toMatchObject({ retrying: 1, synced: 0 })

    const recovery = await handler(makeRequest({ mode: 'recover' }))
    expect(await recovery.json()).toMatchObject({ claimed: 1, retrying: 0, synced: 1 })

    const subsequentRecovery = await handler(makeRequest({ mode: 'recover' }))
    expect(await subsequentRecovery.json()).toMatchObject({ claimed: 0, synced: 0 })
    expect(store.markSynced).toHaveBeenCalledWith(expect.objectContaining({ enquiryId: ID }))
    expect(createLead).toHaveBeenCalledTimes(2)
    expect(successfulLeads).toBe(1)
    expect(state).toBe('synced')
  })

  it('leaves automatic processing disabled until an activation boundary exists', async () => {
    const { handler, store, zoho } = makeHarness({
      store: { getAutomaticSyncBoundary: vi.fn(async () => null) },
    })

    const response = await handler(makeRequest({ mode: 'recover' }))

    expect(await response.json()).toMatchObject({ accepted: true, enabled: false, claimed: 0 })
    expect(store.claimPending).not.toHaveBeenCalled()
    expect(zoho.createLead).not.toHaveBeenCalled()
  })

  it('does not create leads for pre-boundary or already-linked enquiries', async () => {
    const { handler, store, zoho } = makeHarness({
      store: {
        claimPending: vi.fn(async () => []),
      },
    })

    const response = await handler(makeRequest({ mode: 'recover' }))
    const payload = await response.json()

    expect(payload).toMatchObject({ accepted: true, mode: 'automatic_recover', claimed: 0 })
    expect(store.claimPending).toHaveBeenCalledWith(expect.objectContaining({
      enquiryIds: null,
      createdAfter: BOUNDARY,
      limit: 5,
    }))
    expect(zoho.refreshAccessToken).not.toHaveBeenCalled()
    expect(zoho.createLead).not.toHaveBeenCalled()
  })

  it('holds uncertain create outcomes for manual reconciliation without retrying', async () => {
    let state = 'not_started'
    const { handler, store, zoho } = makeHarness({
      store: {
        claimPending: vi.fn(async () => {
          if (state !== 'not_started') return []
          state = 'claimed'
          return [makeEnquiry()]
        }),
        markCreationStarted: vi.fn(async () => {
          state = 'request_started'
          return true
        }),
        markFailed: vi.fn(async ({ errorCode }) => {
          if (errorCode === 'zoho_response_unconfirmed') state = 'reconciliation_required'
          return true
        }),
      },
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_response_unconfirmed', true)
        }),
      },
    })

    const first = await handler(makeRequest({ mode: 'trigger', enquiryId: ID }))
    expect(await first.json()).toMatchObject({
      failed: 1,
      manualReconciliationRequired: 1,
    })

    const recovery = await handler(makeRequest({ mode: 'recover' }))
    expect(await recovery.json()).toMatchObject({ claimed: 0, synced: 0 })
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_response_unconfirmed',
      permanent: true,
      nextAttemptAt: null,
    }))
    expect(zoho.createLead).toHaveBeenCalledTimes(1)
    expect(state).toBe('reconciliation_required')
  })

  it('requires the automatic endpoint secret and does not accept a generic batch request', async () => {
    const { handler, store } = makeHarness()

    expect((await handler(makeRequest({ mode: 'recover' }, 'wrong-secret'))).status).toBe(401)
    expect((await handler(makeRequest({ mode: 'batch' }))).status).toBe(400)
    expect(store.claimPending).not.toHaveBeenCalled()
  })
})
