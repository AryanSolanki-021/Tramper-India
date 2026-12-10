import { describe, expect, it, vi } from 'vitest'
import {
  calculateRetryAt,
  createZohoSyncHandler,
  mapEnquiryToZohoLead,
  validateZohoLayout,
  ZohoSyncError,
} from './zohoSync.ts'

const ID = 'f7aa1b22-dc23-4d34-a5b6-123456789abc'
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
          required: true,
          pick_list_values: [{ actual_value: 'Website', display_value: 'Website' }],
        },
        {
          api_name: 'Lead_Status',
          required: false,
          pick_list_values: [{ actual_value: 'Not Contacted', display_value: 'Not Contacted' }],
        },
        { api_name: 'Company', required: true },
        { api_name: 'Supabase_Enquiry_ID', required: true, unique: { casesensitive: false } },
      ],
    }],
    ...overrides,
  }
}

function makeConfig(overrides = {}) {
  return {
    invocationSecret: TOKEN,
    allowedEnquiryIds: new Set([ID]),
    allowBatch: false,
    createdAfter: null,
    leadsLayoutId: 'layout-demo',
    leadSourceValue: 'Website',
    leadStatusValue: null,
    externalIdField: 'Supabase_Enquiry_ID',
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
  const store = {
    getPendingEnquiries: vi.fn(async () => [enquiry]),
    claimPending: vi.fn(async () => [enquiry]),
    markSynced: vi.fn(async () => true),
    markFailed: vi.fn(async () => true),
    ...overrides.store,
  }
  const zoho = {
    refreshAccessToken: vi.fn(async () => 'private-token'),
    getLeadLayouts: vi.fn(async () => [makeLayout()]),
    upsertLead: vi.fn(async () => '5712345678901234567'),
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
  it('preserves a single-word name in Last_Name and Description', () => {
    const lead = mapEnquiryToZohoLead(
      makeEnquiry({ full_name: 'Madonna', email: null }),
      makeLayout(),
      makeConfig(),
    )

    expect(lead.Last_Name).toBe('Madonna')
    expect(lead).not.toHaveProperty('First_Name')
    expect(lead.Description).toContain('Full name: Madonna')
    expect(lead.Company).toBe('Individual Traveller')
    expect(lead.Supabase_Enquiry_ID).toBe(ID)
  })

  it('maps multi-word names, all enquiry details, and configured picklist values', () => {
    const lead = mapEnquiryToZohoLead(makeEnquiry(), makeLayout(), makeConfig())

    expect(lead.First_Name).toBe('Aarav')
    expect(lead.Last_Name).toBe('Sharma')
    expect(lead.Mobile).toBe('+919876543210')
    expect(lead.Email).toBe('aarav@example.test')
    expect(lead.Lead_Source).toBe('Website')
    expect(lead.Lead_Status).toBe('Not Contacted')
    expect(lead.Description).toContain('Himalayan Escape')
    expect(lead.Description).toContain('2027-05-01')
    expect(lead.Description).toContain('Number of travellers: 2')
    expect(lead.Description).toContain('Vegetarian meals requested.')
  })

  it('rejects a missing unique external ID field or invalid website source value', () => {
    const noUniqueKey = makeLayout({
      sections: [{ fields: makeLayout().sections[0].fields.map((field) => (
        field.api_name === 'Supabase_Enquiry_ID' ? { ...field, unique: {} } : field
      )) }],
    })
    expect(() => mapEnquiryToZohoLead(makeEnquiry(), noUniqueKey, makeConfig()))
      .toThrowError(ZohoSyncError)
    expect(() => mapEnquiryToZohoLead(
      makeEnquiry(),
      makeLayout(),
      makeConfig({ leadSourceValue: 'Unknown Source' }),
    )).toThrowError(ZohoSyncError)
  })

  it('rejects mandatory fields that the mapping cannot provide', () => {
    const layout = makeLayout({
      sections: [{
        fields: [...makeLayout().sections[0].fields, { api_name: 'Custom_Mandatory', required: true }],
      }],
    })
    expect(() => mapEnquiryToZohoLead(makeEnquiry(), layout, makeConfig()))
      .toThrowError(ZohoSyncError)
  })

  it('validates account layout before a worker can claim any rows', async () => {
    const invalidLayout = makeLayout({
      sections: [{
        fields: makeLayout().sections[0].fields.filter((field) => field.api_name !== 'Supabase_Enquiry_ID'),
      }],
    })
    expect(() => validateZohoLayout(invalidLayout, makeConfig())).toThrowError(ZohoSyncError)

    const { handler, store } = makeDependencies({ zoho: { getLeadLayouts: vi.fn(async () => [invalidLayout]) } })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    expect(response.status).toBe(503)
    expect(store.claimPending).not.toHaveBeenCalled()
  })
})

describe('Zoho sync handler', () => {
  it('rejects unauthorized calls and unapproved enquiry IDs before contacting Zoho', async () => {
    const { handler, zoho } = makeDependencies()
    expect((await handler(request({ mode: 'sync', enquiryIds: [ID] }, 'wrong-secret'))).status).toBe(401)
    expect((await handler(request({
      mode: 'sync',
      enquiryIds: ['a7aa1b22-dc23-4d34-a5b6-123456789abc'],
    }))).status).toBe(403)
    expect(zoho.refreshAccessToken).not.toHaveBeenCalled()
  })

  it('dry-runs only configured synthetic IDs without creating leads', async () => {
    const { handler, zoho, store } = makeDependencies()
    const response = await handler(request({ mode: 'dry_run', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.records).toEqual([expect.objectContaining({ enquiryId: ID, ready: true })])
    expect(payload.records[0].fieldApiNames).not.toContain('Layout')
    expect(zoho.upsertLead).not.toHaveBeenCalled()
    expect(store.claimPending).not.toHaveBeenCalled()
  })

  it('claims records, upserts with the stable external key, and marks accepted Zoho IDs synced', async () => {
    const { handler, zoho, store } = makeDependencies()
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({ accepted: true, claimed: 1, synced: 1, unresolved: 0 })
    expect(zoho.upsertLead).toHaveBeenCalledWith(
      'private-token',
      'layout-demo',
      'Supabase_Enquiry_ID',
      expect.objectContaining({ Supabase_Enquiry_ID: ID }),
    )
    expect(store.markSynced).toHaveBeenCalledWith(expect.objectContaining({
      enquiryId: ID,
      zohoLeadId: '5712345678901234567',
    }))
  })

  it('records a transient Zoho failure with a scheduled retry', async () => {
    const { handler, store } = makeDependencies({
      zoho: { upsertLead: vi.fn(async () => { throw new ZohoSyncError('zoho_rate_limited', false) }) },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))
    const payload = await response.json()

    expect(payload.retrying).toBe(1)
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_rate_limited',
      permanent: false,
      nextAttemptAt: '2026-12-11T00:00:30.000Z',
    }))
  })

  it('marks invalid enquiry data terminal instead of retrying it indefinitely', async () => {
    const invalidEnquiry = makeEnquiry({ full_name: ' ' })
    const { handler, store } = makeDependencies({
      store: { claimPending: vi.fn(async () => [invalidEnquiry]) },
    })
    const response = await handler(request({ mode: 'sync', enquiryIds: [ID] }))

    expect((await response.json()).failed).toBe(1)
    expect(store.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'zoho_invalid_lead_data',
      permanent: true,
      nextAttemptAt: null,
    }))
  })

  it('reconciles an uncertain database completion with the same unique enquiry ID', async () => {
    const createdLeads = new Map()
    let completionAttempts = 0
    const { handler, zoho } = makeDependencies({
      store: {
        markSynced: vi.fn(async ({ zohoLeadId }) => {
          completionAttempts += 1
          return completionAttempts > 1 && zohoLeadId === '5712345678901234567'
        }),
      },
      zoho: {
        upsertLead: vi.fn(async (_token, _layoutId, externalIdField, lead) => {
          const enquiryId = lead[externalIdField]
          if (!createdLeads.has(enquiryId)) createdLeads.set(enquiryId, '5712345678901234567')
          return createdLeads.get(enquiryId)
        }),
      },
    })

    const body = { mode: 'sync', enquiryIds: [ID] }
    const first = await handler(request(body))
    const second = await handler(request(body))
    expect((await first.json()).unresolved).toBe(1)
    expect((await second.json()).synced).toBe(1)
    expect(zoho.upsertLead).toHaveBeenCalledTimes(2)
    expect(createdLeads.size).toBe(1)
  })

  it('fails closed for unconfigured batch processing', async () => {
    const { handler, zoho } = makeDependencies()
    const response = await handler(request({ mode: 'batch' }))
    expect(response.status).toBe(403)
    expect(zoho.refreshAccessToken).not.toHaveBeenCalled()
  })

  it('requires an explicit cutoff for batch claims', async () => {
    const createdAfter = '2026-12-10T00:00:00.000Z'
    const { handler, store } = makeDependencies({
      config: { allowBatch: true, createdAfter },
    })
    const response = await handler(request({ mode: 'batch', limit: 3 }))

    expect(response.status).toBe(200)
    expect(store.claimPending).toHaveBeenCalledWith(expect.objectContaining({
      enquiryIds: null,
      createdAfter,
      limit: 3,
    }))
  })

  it('bounds exponential retries and adds jitter', () => {
    expect(calculateRetryAt(1, 0, () => 0.5)).toBe('1970-01-01T00:00:30.000Z')
    expect(Date.parse(calculateRetryAt(50, 0, () => 1))).toBe(24 * 60 * 60 * 1000 - 5 * 60 * 1000)
  })
})
