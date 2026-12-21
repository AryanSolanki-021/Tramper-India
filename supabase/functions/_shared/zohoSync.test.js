import { describe, expect, it, vi } from 'vitest'
import {
  calculateRetryAt,
  createZohoSyncHandler,
  mapEnquiryToZohoLead,
  validateZohoLayout,
  ZohoSyncError,
} from './zohoSync.ts'

const ID = 'f7aa1b22-dc23-4d34-a5b6-123456789abc'
const SECOND_ID = 'a7aa1b22-dc23-4d34-a5b6-123456789abc'
const TOKEN = 'server-only-test-secret-that-is-long-enough'

function makeEnquiry(overrides = {}) {
  return {
    id: ID,
    full_name: 'Aarav Sharma',
    mobile_number: '+919876543210',
    email: 'aarav@example.test',
    interested_package: 'Himalayan Escape',
    expected_travel_date: '2027-05-01',
    number_of_travellers: 2,
    message: 'Vegetarian meals requested.',
    enquiry_source: 'package_detail',
    created_at: '2026-12-11T00:00:00.000Z',
    crm_attempt_count: 1,
    ...overrides,
  }
}

function makeFields(overrides = {}) {
  const fields = [
    { api_name: 'Last_Name', system_mandatory: true },
    { api_name: 'First_Name' },
    { api_name: 'Mobile' },
    { api_name: 'Email' },
    { api_name: 'Description' },
    { api_name: 'Lead_Source' },
    { api_name: 'Lead_Status' },
    { api_name: 'Company' },
  ]
  return fields.map((field) => ({
    custom_field: false,
    system_mandatory: false,
    operation_type: { api_create: true },
    ...field,
    ...overrides[field.api_name],
  }))
}

function makeLayout(overrides = {}) {
  return {
    id: 'layout-demo',
    status: 'active',
    sections: [{
      fields: [
        { api_name: 'Last_Name', required: true },
        { api_name: 'First_Name', required: false },
        { api_name: 'Mobile', required: true },
        { api_name: 'Email', required: false },
        { api_name: 'Description', required: false },
        {
          api_name: 'Lead_Source',
          required: false,
          pick_list_values: [{ actual_value: 'Website', display_value: 'Website' }],
        },
        {
          api_name: 'Lead_Status',
          required: false,
          pick_list_values: [{ actual_value: 'Not Contacted', display_value: 'Not Contacted' }],
        },
        { api_name: 'Company', required: true },
      ],
    }],
    ...overrides,
  }
}

function makeConfig(overrides = {}) {
  return {
    invocationSecret: TOKEN,
    allowedEnquiryIds: new Set([ID]),
    leadsLayoutId: 'layout-demo',
    ...overrides,
  }
}

function request(body, token = TOKEN, method = 'POST') {
  return new Request('https://sync.example.test', {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })
}

function makeDependencies(overrides = {}) {
  const enquiry = makeEnquiry()
  const layout = makeLayout()
  const fields = makeFields()
  const store = {
    getPendingEnquiries: vi.fn(async () => [enquiry]),
    claimPending: vi.fn(async () => [enquiry]),
    markCreationStarted: vi.fn(async () => true),
    markSynced: vi.fn(async () => true),
    markFailed: vi.fn(async () => true),
    ...overrides.store,
  }
  const zoho = {
    refreshAccessToken: vi.fn(async () => 'private-token'),
    getLeadLayouts: vi.fn(async () => [layout]),
    getLeadLayout: vi.fn(async () => layout),
    getLeadFields: vi.fn(async () => fields),
    createLead: vi.fn(async () => '5712345678901234567'),
    ...overrides.zoho,
  }
  return {
    store,
    zoho,
    handler: createZohoSyncHandler({
      config: makeConfig(overrides.config),
      store,
      zoho,
      now: () => Date.parse('2026-12-11T00:00:00.000Z'),
      random: () => 0.5,
    }),
  }
}

describe('Zoho enquiry mapping', () => {
  it('uses standard fields and preserves a single-word name', () => {
    const lead = mapEnquiryToZohoLead(
      makeEnquiry({ full_name: 'Madonna', email: null }),
      makeLayout(),
      makeFields(),
      makeConfig(),
    )

    expect(lead.Last_Name).toBe('Madonna')
    expect(lead).not.toHaveProperty('First_Name')
    expect(lead.Description).toContain('Full name: Madonna')
    expect(lead.Company).toBe('Individual Traveller')
    expect(lead).not.toHaveProperty('Supabase_Enquiry_ID')
  })

  it('maps name, phone, optional email, supported picklists, and enquiry details', () => {
    const lead = mapEnquiryToZohoLead(makeEnquiry(), makeLayout(), makeFields(), makeConfig())

    expect(lead.First_Name).toBe('Aarav')
    expect(lead.Last_Name).toBe('Sharma')
    expect(lead.Mobile).toBe('+919876543210')
    expect(lead.Email).toBe('aarav@example.test')
    expect(lead.Lead_Source).toBe('Website')
    expect(lead.Lead_Status).toBe('Not Contacted')
    expect(lead.Description.startsWith(`Enquiry reference: ${ID}`)).toBe(true)
    expect(lead.Description).toContain('Himalayan Escape')
    expect(lead.Description).toContain('2027-05-01')
    expect(lead.Description).toContain('Number of travellers: 2')
    expect(lead.Description).toContain('Vegetarian meals requested.')
    expect(lead.Description).toContain(ID)
  })

  it('maps immutable fixed-departure enquiry snapshots into the CRM description', () => {
    const enquiry = makeEnquiry({
      interested_package: 'Yatra',
      package_name_snapshot: 'Char Dham Yatra',
      departure_type_snapshot: 'fixed',
      selected_batch_id: 'a7aa1b22-dc23-4d34-a5b6-123456789abc',
      departure_date_snapshot: '2027-05-10',
      return_date_snapshot: '2027-05-21',
      effective_price_snapshot: '24999',
      price_basis_snapshot: 'Per person',
    })
    const lead = mapEnquiryToZohoLead(enquiry, makeLayout(), makeFields(), makeConfig())

    expect(lead.Description).toContain('Enquiry reference: f7aa1b22-dc23-4d34-a5b6-123456789abc')
    expect(lead.Description).toContain('Package: Char Dham Yatra')
    expect(lead.Description).toContain('Departure Type: Fixed Departure')
    expect(lead.Description).toContain('Departure Date: 2027-05-10')
    expect(lead.Description).toContain('Return Date: 2027-05-21')
    expect(lead.Description).toContain('Package Price: ₹24,999 Per person')
  })

  it('keeps the enquiry UUID and structured details when a long message is truncated', () => {
    const longMessage = 'Customer message '.repeat(500)
    const lead = mapEnquiryToZohoLead(
      makeEnquiry({ message: longMessage }),
      makeLayout(),
      makeFields(),
      makeConfig(),
    )
    const lines = lead.Description.split('\n')

    expect(lead.Description).toHaveLength(3200)
    expect(lines[0]).toBe(`Enquiry reference: ${ID}`)
    expect(lead.Description).toContain('Interested package/destination: Himalayan Escape')
    expect(lead.Description).toContain('Expected travel date: 2027-05-01')
    expect(lead.Description).toContain('Number of travellers: 2')
    expect(lead.Description).toContain('Enquiry source: package_detail')
    expect(lead.Description).toContain('Additional requirements: Customer message')
  })

  it('omits absent optional email and unsupported optional picklist defaults', () => {
    const layout = makeLayout({
      sections: [{
        fields: makeLayout().sections[0].fields.map((field) => (
          field.api_name === 'Lead_Source' || field.api_name === 'Lead_Status'
            ? { ...field, pick_list_values: [{ actual_value: 'Other' }] }
            : field
        )),
      }],
    })
    const lead = mapEnquiryToZohoLead(
      makeEnquiry({ email: null }),
      layout,
      makeFields(),
      makeConfig(),
    )

    expect(lead).not.toHaveProperty('Email')
    expect(lead).not.toHaveProperty('Lead_Source')
    expect(lead).not.toHaveProperty('Lead_Status')
  })

  it('rejects unsupported required fields and missing writable standard fields', () => {
    const requiredSource = makeLayout({
      sections: [{
        fields: makeLayout().sections[0].fields.map((field) => (
          field.api_name === 'Lead_Source'
            ? { ...field, required: true, pick_list_values: [{ actual_value: 'Other' }] }
            : field
        )),
      }],
    })
    expect(() => validateZohoLayout(requiredSource, makeFields(), makeConfig()))
      .toThrowError(ZohoSyncError)

    const noMobile = makeFields({ Mobile: { operation_type: { api_create: false } } })
    expect(() => validateZohoLayout(makeLayout(), noMobile, makeConfig()))
      .toThrowError(ZohoSyncError)
  })

  it('rejects mandatory fields outside the standard mapping', () => {
    const layout = makeLayout({
      sections: [{
        fields: [...makeLayout().sections[0].fields, {
          api_name: 'Account_Region',
          required: true,
          operation_type: { api_create: true },
        }],
      }],
    })
    const fields = [...makeFields(), {
      api_name: 'Account_Region',
      custom_field: true,
      operation_type: { api_create: true },
    }]

    expect(() => validateZohoLayout(layout, fields, makeConfig())).toThrowError(ZohoSyncError)
  })

  it('rejects system-mandatory metadata fields absent from the selected layout', () => {
    const fields = [
      ...makeFields(),
      {
        api_name: 'Unmapped_System_Field',
        system_mandatory: true,
        custom_field: false,
        operation_type: { api_create: true },
      },
    ]

    expect(() => validateZohoLayout(makeLayout(), fields, makeConfig()))
      .toThrowError(ZohoSyncError)
  })
})

describe('Zoho sync handler', () => {
  it('rejects unauthorized and unallowlisted requests before claiming records', async () => {
    const { handler, zoho, store } = makeDependencies()
    expect((await handler(request({ mode: 'sync', enquiryIds: [ID] }, 'wrong-secret'))).status).toBe(401)
    expect((await handler(request({ mode: 'sync', enquiryIds: [SECOND_ID] }))).status).toBe(403)
    expect(zoho.refreshAccessToken).not.toHaveBeenCalled()
    expect(store.claimPending).not.toHaveBeenCalled()
  })

  it('dry-runs allowlisted synthetic IDs without claiming or creating Leads', async () => {
    const { handler, zoho, store } = makeDependencies()
    const response = await handler(request({ mode: 'dry_run', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.records).toEqual([expect.objectContaining({ enquiryId: ID, ready: true })])
    expect(payload.records[0].fieldApiNames).not.toContain('Layout')
    expect(zoho.createLead).not.toHaveBeenCalled()
    expect(store.claimPending).not.toHaveBeenCalled()
  })

  it('creates a standard Lead and marks its Zoho ID synced', async () => {
    const { handler, zoho, store } = makeDependencies()
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()
    const [accessToken, lead] = zoho.createLead.mock.calls[0]

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      accepted: true,
      claimed: 1,
      synced: 1,
      unresolved: 0,
      manualReconciliationRequired: 0,
    })
    expect(accessToken).toBe('private-token')
    expect(lead).toMatchObject({
      Last_Name: 'Sharma',
      First_Name: 'Aarav',
      Mobile: '+919876543210',
      Email: 'aarav@example.test',
      Description: expect.stringContaining(ID),
    })
    expect(lead).not.toHaveProperty('Supabase_Enquiry_ID')
    expect(store.markSynced).toHaveBeenCalledWith(expect.objectContaining({
      enquiryId: ID,
      zohoLeadId: '5712345678901234567',
    }))
    expect(store.markCreationStarted).toHaveBeenCalledWith(expect.objectContaining({
      enquiryId: ID,
    }))
    expect(store.markCreationStarted.mock.invocationCallOrder[0])
      .toBeLessThan(zoho.createLead.mock.invocationCallOrder[0])
  })

  it('uses the specific-layout endpoint if the list response omits section details', async () => {
    const layout = makeLayout()
    const { handler, zoho } = makeDependencies({
      zoho: {
        getLeadLayouts: vi.fn(async () => [{ id: layout.id, status: layout.status }]),
        getLeadLayout: vi.fn(async () => layout),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).synced).toBe(1)
    expect(zoho.getLeadLayout).toHaveBeenCalledWith('private-token', 'layout-demo')
  })

  it('creates separate Leads for repeated enquiries from the same person', async () => {
    const first = makeEnquiry()
    const second = makeEnquiry({ id: SECOND_ID })
    const { handler, zoho } = makeDependencies({
      config: { allowedEnquiryIds: new Set([ID, SECOND_ID]) },
      store: { claimPending: vi.fn(async () => [first, second]) },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID, SECOND_ID] }))

    expect((await response.json()).synced).toBe(2)
    expect(zoho.createLead).toHaveBeenCalledTimes(2)
    expect(zoho.createLead.mock.calls.map(([, lead]) => lead.Description))
      .toEqual(expect.arrayContaining([expect.stringContaining(ID), expect.stringContaining(SECOND_ID)]))
  })

  it('creates and syncs a Lead when the enquiry has no email address', async () => {
    const enquiry = makeEnquiry({ email: null })
    const { handler, zoho, store } = makeDependencies({
      store: { claimPending: vi.fn(async () => [enquiry]) },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(payload.synced).toBe(1)
    expect(zoho.createLead.mock.calls[0][1]).not.toHaveProperty('Email')
    expect(store.markSynced).toHaveBeenCalledWith(expect.objectContaining({
      enquiryId: ID,
      zohoLeadId: '5712345678901234567',
    }))
  })

  it('marks authentication errors terminal without sending a Lead request', async () => {
    const { handler, zoho, store } = makeDependencies({
      zoho: {
        refreshAccessToken: vi.fn(async () => {
          throw new ZohoSyncError('zoho_auth_failed', true)
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(response.status).toBe(503)
    expect(payload.failed).toBe(1)
    expect(zoho.createLead).not.toHaveBeenCalled()
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_auth_failed',
      permanent: true,
      nextAttemptAt: null,
    }))
  })

  it('marks explicit Zoho validation failures terminal', async () => {
    const { handler, store } = makeDependencies({
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_invalid_lead_data', true)
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).failed).toBe(1)
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_invalid_lead_data',
      permanent: true,
      nextAttemptAt: null,
    }))
  })

  it('retries definite temporary pre-send failures with bounded backoff', async () => {
    const { handler, zoho, store } = makeDependencies({
      zoho: {
        getLeadFields: vi.fn(async () => {
          throw new ZohoSyncError('zoho_network_error', false)
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(payload.retrying).toBe(1)
    expect(zoho.createLead).not.toHaveBeenCalled()
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_network_error',
      permanent: false,
      nextAttemptAt: '2026-12-11T00:00:30.000Z',
    }))
    expect(store.markCreationStarted).not.toHaveBeenCalled()
  })

  it('does not send a create request when the durable start marker cannot be confirmed', async () => {
    const store = {
      getPendingEnquiries: vi.fn(async () => [makeEnquiry()]),
      claimPending: vi.fn(async () => [makeEnquiry()]),
      markCreationStarted: vi.fn(async () => {
        throw new Error('database connection lost')
      }),
      markSynced: vi.fn(async () => true),
      markFailed: vi.fn(async () => true),
    }
    const { handler, zoho } = makeDependencies({
      store,
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).unresolved).toBe(1)
    expect(zoho.createLead).not.toHaveBeenCalled()
    expect(store.markFailed).not.toHaveBeenCalled()
  })

  it('holds a crash after the create request starts for manual reconciliation', async () => {
    let state = 'not_started'
    const store = {
      getPendingEnquiries: vi.fn(async () => [makeEnquiry()]),
      claimPending: vi.fn(async () => {
        if (state !== 'not_started') return []
        state = 'claimed'
        return [makeEnquiry()]
      }),
      markCreationStarted: vi.fn(async () => {
        state = 'request_started'
        return true
      }),
      markSynced: vi.fn(async () => true),
      markFailed: vi.fn(async ({ errorCode }) => {
        if (errorCode === 'zoho_response_unconfirmed') state = 'reconciliation_required'
        return true
      }),
    }
    const { handler, zoho } = makeDependencies({
      store,
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_response_unconfirmed', true)
        }),
      },
    })
    const first = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const second = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await first.json()).manualReconciliationRequired).toBe(1)
    expect((await second.json()).claimed).toBe(0)
    expect(state).toBe('reconciliation_required')
    expect(zoho.createLead).toHaveBeenCalledTimes(1)
  })

  it('treats a create-call network failure as uncertain even if the client labels it retryable', async () => {
    const { handler, store } = makeDependencies({
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_network_error', false)
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).manualReconciliationRequired).toBe(1)
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_response_unconfirmed',
      permanent: true,
      nextAttemptAt: null,
    }))
  })

  it('allows bounded retry after Zoho definitively rejects a create with rate limiting', async () => {
    const { handler, store } = makeDependencies({
      zoho: {
        createLead: vi.fn(async () => {
          throw new ZohoSyncError('zoho_rate_limited', false)
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).retrying).toBe(1)
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_rate_limited',
      permanent: false,
      nextAttemptAt: '2026-12-11T00:00:30.000Z',
    }))
  })

  it.each([8, 9])(
    'terminally records a definite rate-limit rejection on attempt %i',
    async (attemptCount) => {
      const enquiry = makeEnquiry({ crm_attempt_count: attemptCount })
      const { handler, store } = makeDependencies({
        store: { claimPending: vi.fn(async () => [enquiry]) },
        zoho: {
          createLead: vi.fn(async () => {
            throw new ZohoSyncError('zoho_rate_limited', false)
          }),
        },
      })
      const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
      const payload = await response.json()

      expect(payload.failed).toBe(1)
      expect(payload.retrying).toBe(0)
      expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
        errorCode: 'zoho_rate_limited',
        permanent: true,
        nextAttemptAt: null,
      }))
    },
  )

  it('leaves request_started durable when Zoho succeeds but Supabase completion fails', async () => {
    let state = 'not_started'
    const { handler, store } = makeDependencies({
      store: {
        markCreationStarted: vi.fn(async () => {
          state = 'request_started'
          return true
        }),
        markSynced: vi.fn(async () => {
          throw new Error('database completion response lost')
        }),
      },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(payload).toMatchObject({ synced: 0, unresolved: 1, manualReconciliationRequired: 1 })
    expect(store.markFailed).not.toHaveBeenCalled()
    expect(state).toBe('request_started')
  })

  it('allows only one of two concurrent workers to claim an enquiry', async () => {
    let state = 'not_started'
    const store = {
      getPendingEnquiries: vi.fn(async () => [makeEnquiry()]),
      claimPending: vi.fn(async () => {
        if (state !== 'not_started') return []
        state = 'claimed'
        return [makeEnquiry()]
      }),
      markCreationStarted: vi.fn(async () => {
        state = 'request_started'
        return true
      }),
      markSynced: vi.fn(async () => {
        state = 'synced'
        return true
      }),
      markFailed: vi.fn(async () => true),
    }
    const firstWorker = makeDependencies({ store })
    const secondWorker = makeDependencies({ store })
    const body = { mode: 'sync', enquiryIds: [ID] }
    const [first, second] = await Promise.all([
      firstWorker.handler(request(body)),
      secondWorker.handler(request(body)),
    ])

    expect((await first.json()).claimed + (await second.json()).claimed).toBe(1)
    expect(firstWorker.zoho.createLead.mock.calls.length
      + secondWorker.zoho.createLead.mock.calls.length).toBe(1)
    expect(state).toBe('synced')
  })

  it('keeps batch processing disabled', async () => {
    const { handler, zoho, store } = makeDependencies()
    const response = await handler(request({ mode: 'batch' }))

    expect(response.status).toBe(403)
    expect(zoho.refreshAccessToken).not.toHaveBeenCalled()
    expect(store.claimPending).not.toHaveBeenCalled()
  })
})

describe('retry scheduling', () => {
  it('bounds exponential retries and adds jitter', () => {
    expect(calculateRetryAt(1, 0, () => 0.5)).toBe('1970-01-01T00:00:30.000Z')
    expect(Date.parse(calculateRetryAt(50, 0, () => 1))).toBe(24 * 60 * 60 * 1000 - 5 * 60 * 1000)
  })
})
