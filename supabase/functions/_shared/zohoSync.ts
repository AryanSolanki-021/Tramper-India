export const ZOHO_MAX_BATCH_SIZE = 5
export const ZOHO_MAX_ATTEMPTS = 8
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ZOHO_ID_PATTERN = /^[0-9]{1,32}$/
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000 - 5 * 60 * 1000

export type ZohoSyncErrorCode =
  | 'zoho_auth_failed'
  | 'zoho_layout_configuration'
  | 'zoho_invalid_lead_data'
  | 'zoho_rate_limited'
  | 'zoho_server_error'
  | 'zoho_network_error'
  | 'zoho_response_unconfirmed'

export type ZohoEnquiry = {
  id: string
  full_name: string
  mobile_number: string
  email: string | null
  interested_package: string | null
  expected_travel_date: string | null
  number_of_travellers: number | null
  message: string | null
  enquiry_source: string
  created_at: string
  crm_attempt_count: number
}

export type ZohoLayoutField = {
  api_name?: string
  required?: boolean
  read_only?: boolean
  field_read_only?: boolean
  unique?: boolean | Record<string, unknown>
  external?: unknown
  pick_list_values?: unknown[]
}

export type ZohoLeadLayout = {
  id: string
  status?: string
  sections?: Array<{ fields?: ZohoLayoutField[] }>
}

export type ZohoSyncStore = {
  getPendingEnquiries(ids: string[]): Promise<ZohoEnquiry[]>
  claimPending(input: {
    claimToken: string
    enquiryIds: string[] | null
    createdAfter: string | null
    limit: number
  }): Promise<ZohoEnquiry[]>
  markSynced(input: { enquiryId: string; claimToken: string; zohoLeadId: string }): Promise<boolean>
  markFailed(input: {
    enquiryId: string
    claimToken: string
    errorCode: ZohoSyncErrorCode
    permanent: boolean
    nextAttemptAt: string | null
  }): Promise<boolean>
}

export type ZohoSyncClient = {
  refreshAccessToken(): Promise<string>
  getLeadLayouts(accessToken: string): Promise<ZohoLeadLayout[]>
  upsertLead(
    accessToken: string,
    layoutId: string,
    externalIdField: string,
    lead: Record<string, unknown>,
  ): Promise<string>
}

export type ZohoSyncConfig = {
  invocationSecret: string
  allowedEnquiryIds: ReadonlySet<string>
  allowBatch: boolean
  createdAfter: string | null
  leadsLayoutId: string
  leadSourceValue: string
  leadStatusValue: string | null
  externalIdField: string
}

export class ZohoSyncError extends Error {
  readonly code: ZohoSyncErrorCode
  readonly permanent: boolean

  constructor(code: ZohoSyncErrorCode, permanent: boolean) {
    super(code)
    this.name = 'ZohoSyncError'
    this.code = code
    this.permanent = permanent
  }
}

function jsonResponse(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function fixedTimeStringEquals(left: string, right: string) {
  const encoder = new TextEncoder()
  const leftBytes = encoder.encode(left)
  const rightBytes = encoder.encode(right)
  let difference = leftBytes.length ^ rightBytes.length
  const length = Math.max(leftBytes.length, rightBytes.length)
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0)
  }
  return difference === 0
}

async function readJsonBody(request: Request): Promise<unknown | null> {
  const contentLength = request.headers.get('content-length')
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > 8192) return null
  if (!request.body) return null

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 8192) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } catch {
    return null
  }
}

function parseRequest(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (Object.keys(body).some((key) => !['mode', 'enquiryIds', 'limit'].includes(key))) return null
  if (!['dry_run', 'sync', 'batch'].includes(String(body.mode))) return null

  if (body.mode === 'batch') {
    if (body.enquiryIds !== undefined) return null
    const limit = body.limit === undefined ? ZOHO_MAX_BATCH_SIZE : body.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > ZOHO_MAX_BATCH_SIZE) {
      return null
    }
    return { mode: 'batch' as const, enquiryIds: null, limit }
  }

  if (!Array.isArray(body.enquiryIds)
    || body.enquiryIds.length < 1
    || body.enquiryIds.length > ZOHO_MAX_BATCH_SIZE
    || body.enquiryIds.some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id))
    || new Set(body.enquiryIds).size !== body.enquiryIds.length) return null

  return {
    mode: body.mode as 'dry_run' | 'sync',
    enquiryIds: (body.enquiryIds as string[]).map((id) => id.toLowerCase()),
    limit: Math.min(body.enquiryIds.length, ZOHO_MAX_BATCH_SIZE),
  }
}

function normalizedFieldName(field: ZohoLayoutField) {
  return typeof field.api_name === 'string' ? field.api_name : ''
}

function flattenLayoutFields(layout: ZohoLeadLayout) {
  return (layout.sections ?? []).flatMap((section) => section.fields ?? [])
    .filter((field) => normalizedFieldName(field).length > 0)
}

function isUniqueField(field: ZohoLayoutField) {
  if (field.unique === true) return true
  if (field.unique && typeof field.unique === 'object' && Object.keys(field.unique).length > 0) return true
  return field.external !== undefined && field.external !== null && field.external !== false
}

function picklistValues(field: ZohoLayoutField) {
  return (field.pick_list_values ?? []).flatMap((item) => {
    if (typeof item === 'string') return [item]
    if (!item || typeof item !== 'object') return []
    const value = item as Record<string, unknown>
    const actualValue = value.actual_value ?? value.value ?? value.display_value
    return typeof actualValue === 'string' ? [actualValue] : []
  })
}

function createDescription(enquiry: ZohoEnquiry) {
  return [
    `Full name: ${enquiry.full_name}`,
    enquiry.interested_package ? `Interested package/destination: ${enquiry.interested_package}` : null,
    enquiry.expected_travel_date ? `Expected travel date: ${enquiry.expected_travel_date}` : null,
    enquiry.number_of_travellers !== null ? `Number of travellers: ${enquiry.number_of_travellers}` : null,
    enquiry.message ? `Additional requirements: ${enquiry.message}` : null,
    `Enquiry source: ${enquiry.enquiry_source}`,
    `Enquiry reference: ${enquiry.id}`,
  ].filter((line): line is string => line !== null).join('\n').slice(0, 3200)
}

export function mapEnquiryToZohoLead(
  enquiry: ZohoEnquiry,
  layout: ZohoLeadLayout,
  config: Pick<ZohoSyncConfig, 'leadsLayoutId' | 'leadSourceValue' | 'leadStatusValue' | 'externalIdField'>,
) {
  if (layout.id !== config.leadsLayoutId || layout.status !== 'active') {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  const fields = flattenLayoutFields(layout)
  const fieldsByName = new Map(fields.map((field) => [normalizedFieldName(field), field]))
  const mustHave = (name: string) => {
    const field = fieldsByName.get(name)
    if (!field || field.read_only === true || field.field_read_only === true) {
      throw new ZohoSyncError('zoho_layout_configuration', true)
    }
    return field
  }

  const externalField = mustHave(config.externalIdField)
  if (!isUniqueField(externalField)) throw new ZohoSyncError('zoho_layout_configuration', true)
  mustHave('Mobile')
  const sourceField = mustHave('Lead_Source')
  mustHave('Description')
  mustHave('Last_Name')
  mustHave('Email')
  const websiteSource = picklistValues(sourceField).includes(config.leadSourceValue)
  if (!websiteSource) throw new ZohoSyncError('zoho_layout_configuration', true)

  const fullName = enquiry.full_name.trim()
  const nameParts = fullName.split(/\s+/).filter(Boolean)
  if (!fullName || nameParts.length === 0 || !enquiry.mobile_number) {
    throw new ZohoSyncError('zoho_invalid_lead_data', true)
  }

  const lead: Record<string, unknown> = {
    Last_Name: nameParts.length > 1 ? nameParts.slice(1).join(' ') : fullName,
    Mobile: enquiry.mobile_number,
    Description: createDescription(enquiry),
    Lead_Source: config.leadSourceValue,
    [config.externalIdField]: enquiry.id,
    Layout: { id: config.leadsLayoutId },
  }
  const firstNameField = fieldsByName.get('First_Name')
  if (nameParts.length > 1 && firstNameField) lead.First_Name = nameParts[0]
  else if (firstNameField?.required) lead.First_Name = fullName
  if (enquiry.email) lead.Email = enquiry.email

  const companyField = fieldsByName.get('Company')
  if (companyField?.required) lead.Company = 'Individual Traveller'

  const statusField = fieldsByName.get('Lead_Status')
  if (statusField) {
    const allowedStatuses = picklistValues(statusField)
    const desiredStatus = config.leadStatusValue ?? 'Not Contacted'
    if (allowedStatuses.includes(desiredStatus)) {
      lead.Lead_Status = desiredStatus
    } else if (config.leadStatusValue || statusField.required) {
      throw new ZohoSyncError('zoho_layout_configuration', true)
    }
  } else if (config.leadStatusValue) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }

  const mappedFields = new Set(Object.keys(lead).filter((key) => key !== 'Layout'))
  if (fields.some((field) => field.required
    && (field.read_only === true || field.field_read_only === true || !mappedFields.has(normalizedFieldName(field))))) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  return lead
}

export function validateZohoLayout(
  layout: ZohoLeadLayout,
  config: Pick<ZohoSyncConfig, 'leadsLayoutId' | 'leadSourceValue' | 'leadStatusValue' | 'externalIdField'>,
) {
  mapEnquiryToZohoLead({
    id: '00000000-0000-4000-8000-000000000001',
    full_name: 'Synthetic Layout Check',
    mobile_number: '+919876543210',
    email: null,
    interested_package: 'Synthetic package',
    expected_travel_date: '2099-01-01',
    number_of_travellers: 1,
    message: 'Synthetic layout validation only.',
    enquiry_source: 'contact_page',
    created_at: '2099-01-01T00:00:00.000Z',
    crm_attempt_count: 0,
  }, layout, config)
}

export function calculateRetryAt(attemptCount: number, now = Date.now(), random = Math.random) {
  const exponentialDelay = Math.min(MAX_RETRY_DELAY_MS, 30_000 * (2 ** Math.max(0, attemptCount - 1)))
  const jitter = 0.8 + random() * 0.4
  return new Date(now + Math.min(MAX_RETRY_DELAY_MS, Math.round(exponentialDelay * jitter))).toISOString()
}

export function createZohoSyncHandler(dependencies: {
  config: ZohoSyncConfig
  store: ZohoSyncStore
  zoho: ZohoSyncClient
  now?: () => number
  random?: () => number
}) {
  const { config, store, zoho } = dependencies

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405)
    const authorization = request.headers.get('authorization') ?? ''
    const suppliedSecret = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (suppliedSecret.length < 32
      || suppliedSecret.length > 512
      || !fixedTimeStringEquals(suppliedSecret, config.invocationSecret)) {
      return jsonResponse({ error: 'unauthorized' }, 401)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
      return jsonResponse({ error: 'content_type_must_be_json' }, 415)
    }

    const body = await readJsonBody(request)
    const parsed = parseRequest(body)
    if (!parsed) return jsonResponse({ error: 'invalid_request' }, 400)

    if (parsed.mode === 'batch') {
      if (!config.allowBatch || !config.createdAfter) {
        return jsonResponse({ error: 'batch_sync_disabled' }, 403)
      }
    } else if (parsed.enquiryIds?.some((id) => !config.allowedEnquiryIds.has(id))) {
      return jsonResponse({ error: 'enquiry_id_not_allowlisted' }, 403)
    }

    let accessToken: string
    let layout: ZohoLeadLayout | undefined
    try {
      accessToken = await zoho.refreshAccessToken()
      const layouts = await zoho.getLeadLayouts(accessToken)
      layout = layouts.find((candidate) => candidate.id === config.leadsLayoutId)
      if (!layout) return jsonResponse({ error: 'zoho_layout_unavailable' }, 503)
      validateZohoLayout(layout, config)
    } catch {
      return jsonResponse({ error: 'zoho_preflight_failed' }, 503)
    }

    if (parsed.mode === 'dry_run') {
      try {
        const enquiries = await store.getPendingEnquiries(parsed.enquiryIds!)
        if (enquiries.length !== parsed.enquiryIds!.length) {
          return jsonResponse({ error: 'selected_enquiries_unavailable' }, 404)
        }
        const results = enquiries.map((enquiry) => {
          try {
            const lead = mapEnquiryToZohoLead(enquiry, layout!, config)
            return {
              enquiryId: enquiry.id,
              ready: true,
              fieldApiNames: Object.keys(lead).filter((name) => name !== 'Layout'),
            }
          } catch (error) {
            const code = error instanceof ZohoSyncError ? error.code : 'zoho_invalid_lead_data'
            return { enquiryId: enquiry.id, ready: false, error: code }
          }
        })
        return jsonResponse({ accepted: true, mode: 'dry_run', records: results }, 200)
      } catch {
        return jsonResponse({ error: 'enquiry_lookup_failed' }, 503)
      }
    }

    const claimToken = crypto.randomUUID()
    let claimed: ZohoEnquiry[]
    try {
      claimed = await store.claimPending({
        claimToken,
        enquiryIds: parsed.mode === 'batch' ? null : parsed.enquiryIds,
        createdAfter: parsed.mode === 'batch' ? config.createdAfter : null,
        limit: parsed.limit,
      })
    } catch {
      return jsonResponse({ error: 'enquiry_claim_failed' }, 503)
    }

    let synced = 0
    let retrying = 0
    let failed = 0
    let unresolved = 0
    for (const enquiry of claimed) {
      let zohoLeadId: string
      try {
        const lead = mapEnquiryToZohoLead(enquiry, layout, config)
        zohoLeadId = await zoho.upsertLead(accessToken, config.leadsLayoutId, config.externalIdField, lead)
        if (!ZOHO_ID_PATTERN.test(zohoLeadId)) throw new ZohoSyncError('zoho_response_unconfirmed', false)
      } catch (error) {
        const failure = error instanceof ZohoSyncError
          ? error
          : new ZohoSyncError('zoho_network_error', false)
        const terminal = failure.permanent || enquiry.crm_attempt_count >= ZOHO_MAX_ATTEMPTS
        try {
          const saved = await store.markFailed({
            enquiryId: enquiry.id,
            claimToken,
            errorCode: failure.code,
            permanent: terminal,
            nextAttemptAt: terminal
              ? null
              : calculateRetryAt(enquiry.crm_attempt_count, dependencies.now?.() ?? Date.now(), dependencies.random),
          })
          if (!saved) unresolved += 1
          else if (terminal) failed += 1
          else retrying += 1
        } catch {
          unresolved += 1
        }
        continue
      }

      try {
        const saved = await store.markSynced({ enquiryId: enquiry.id, claimToken, zohoLeadId })
        if (saved) synced += 1
        else unresolved += 1
      } catch {
        unresolved += 1
      }
    }

    return jsonResponse({
      accepted: true,
      mode: parsed.mode,
      claimed: claimed.length,
      synced,
      retrying,
      failed,
      unresolved,
    }, 200)
  }
}
