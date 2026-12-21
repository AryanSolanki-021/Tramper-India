export const ZOHO_MAX_BATCH_SIZE = 5
export const ZOHO_MAX_ATTEMPTS = 8
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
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
  selected_batch_id?: string | null
  departure_type_snapshot?: 'flexible' | 'fixed' | null
  departure_date_snapshot?: string | null
  return_date_snapshot?: string | null
  effective_price_snapshot?: number | string | null
  price_basis_snapshot?: string | null
  package_name_snapshot?: string | null
}

export type ZohoLayoutField = {
  api_name?: string
  required?: boolean
  read_only?: boolean
  field_read_only?: boolean
  custom_field?: boolean
  system_mandatory?: boolean
  operation_type?: { api_create?: boolean }
  pick_list_values?: unknown[]
}

export type ZohoLeadField = ZohoLayoutField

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
  markCreationStarted(input: { enquiryId: string; claimToken: string }): Promise<boolean>
  markSynced(input: { enquiryId: string; claimToken: string; zohoLeadId: string }): Promise<boolean>
  markFailed(input: {
    enquiryId: string
    claimToken: string
    errorCode: ZohoSyncErrorCode
    permanent: boolean
    nextAttemptAt: string | null
  }): Promise<boolean>
}

export type ZohoAutomaticSyncStore = ZohoSyncStore & {
  getAutomaticSyncBoundary(): Promise<string | null>
}

export type ZohoTokenRefreshClaim =
  | { state: 'cached'; encryptedToken: string; expiresAt: string }
  | { state: 'acquired' }
  | { state: 'waiting' }

export type ZohoTokenCacheStore = {
  getOrClaimZohoTokenRefresh(claimToken: string): Promise<ZohoTokenRefreshClaim>
  saveZohoAccessToken(input: {
    claimToken: string
    encryptedToken: string
    expiresAt: string
  }): Promise<boolean>
  releaseZohoTokenRefresh(claimToken: string): Promise<void>
  invalidateZohoAccessToken(encryptedToken: string): Promise<void>
}

export type ZohoSyncClient = {
  refreshAccessToken(): Promise<string>
  getLeadLayouts(accessToken: string): Promise<ZohoLeadLayout[]>
  getLeadLayout(accessToken: string, layoutId: string): Promise<ZohoLeadLayout>
  getLeadFields(accessToken: string): Promise<ZohoLeadField[]>
  createLead(
    accessToken: string,
    lead: Record<string, unknown>,
  ): Promise<string>
}

export type ZohoSyncConfig = {
  invocationSecret: string
  allowedEnquiryIds: ReadonlySet<string>
  leadsLayoutId: string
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

function classifyLeadCreateFailure(error: unknown) {
  if (!(error instanceof ZohoSyncError)) {
    return new ZohoSyncError('zoho_response_unconfirmed', true)
  }
  if (error.code === 'zoho_rate_limited') {
    return new ZohoSyncError('zoho_rate_limited', false)
  }
  if (error.code === 'zoho_auth_failed' || error.code === 'zoho_invalid_lead_data') {
    return new ZohoSyncError(error.code, true)
  }
  return new ZohoSyncError('zoho_response_unconfirmed', true)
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

function hasCompleteLayoutFields(layout: ZohoLeadLayout) {
  const sections = layout.sections
  return Boolean(sections?.length)
    && sections.every((section) => Array.isArray(section.fields)
      && section.fields.every((field) => typeof field.required === 'boolean'))
    && flattenLayoutFields(layout).length > 0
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

function combineFieldMetadata(metadata: ZohoLeadField | undefined, layoutField: ZohoLayoutField | undefined) {
  if (!metadata && !layoutField) return undefined
  return {
    ...metadata,
    ...layoutField,
    operation_type: {
      ...metadata?.operation_type,
      ...layoutField?.operation_type,
    },
    required: layoutField?.required ?? metadata?.required,
    system_mandatory: metadata?.system_mandatory ?? layoutField?.system_mandatory,
    pick_list_values: layoutField?.pick_list_values ?? metadata?.pick_list_values,
  }
}

function createDescription(enquiry: ZohoEnquiry) {
  const packageName = enquiry.package_name_snapshot || enquiry.interested_package
  const price = enquiry.effective_price_snapshot === null || enquiry.effective_price_snapshot === undefined
    ? null
    : Number(enquiry.effective_price_snapshot)
  const packageDescription = enquiry.departure_type_snapshot === 'fixed'
    ? (packageName ? `Package: ${packageName}` : null)
    : (enquiry.interested_package ? `Interested package/destination: ${enquiry.interested_package}` : null)
  const lines = [
    `Enquiry reference: ${enquiry.id}`,
    `Full name: ${enquiry.full_name}`,
    packageDescription,
    enquiry.departure_type_snapshot === 'fixed' ? 'Departure Type: Fixed Departure' : null,
    enquiry.departure_date_snapshot ? `Departure Date: ${enquiry.departure_date_snapshot}` : null,
    enquiry.return_date_snapshot ? `Return Date: ${enquiry.return_date_snapshot}` : null,
    enquiry.departure_type_snapshot === 'fixed' && price !== null && Number.isFinite(price)
      ? `Package Price: ₹${price.toLocaleString('en-IN', { maximumFractionDigits: 2 })}${enquiry.price_basis_snapshot ? ` ${enquiry.price_basis_snapshot}` : ''}`
      : null,
    enquiry.expected_travel_date ? `Expected travel date: ${enquiry.expected_travel_date}` : null,
    enquiry.number_of_travellers !== null ? `Number of travellers: ${enquiry.number_of_travellers}` : null,
    `Enquiry source: ${enquiry.enquiry_source}`,
  ].filter((line): line is string => line !== null)
  const descriptionWithoutMessage = lines.join('\n')
  if (!enquiry.message) return descriptionWithoutMessage.slice(0, 3200)

  const messagePrefix = 'Additional requirements: '
  const separator = descriptionWithoutMessage.length > 0 ? '\n' : ''
  const availableMessageLength = Math.max(
    0,
    3200 - descriptionWithoutMessage.length - separator.length - messagePrefix.length,
  )
  if (availableMessageLength === 0) return descriptionWithoutMessage.slice(0, 3200)
  return `${descriptionWithoutMessage}${separator}${messagePrefix}${enquiry.message.slice(0, availableMessageLength)}`
}

export function mapEnquiryToZohoLead(
  enquiry: ZohoEnquiry,
  layout: ZohoLeadLayout,
  fieldsMetadata: ZohoLeadField[],
  config: Pick<ZohoSyncConfig, 'leadsLayoutId'>,
) {
  if (layout.id !== config.leadsLayoutId || layout.status !== 'active') {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  const layoutFields = flattenLayoutFields(layout)
  if (layoutFields.some((field) => typeof field.required !== 'boolean')
    || fieldsMetadata.some((field) => typeof field.system_mandatory !== 'boolean')) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  const layoutFieldsByName = new Map(layoutFields.map((field) => [normalizedFieldName(field), field]))
  const metadataByName = new Map(fieldsMetadata.map((field) => [normalizedFieldName(field), field]))
  const fieldFor = (name: string) => combineFieldMetadata(
    metadataByName.get(name),
    layoutFieldsByName.get(name),
  )
  const canCreate = (field: ZohoLayoutField | undefined) => (
    field !== undefined
    && field.custom_field !== true
    && field.read_only !== true
    && field.field_read_only !== true
    && field.operation_type?.api_create === true
  )
  const required = (field: ZohoLayoutField | undefined) => (
    field?.required === true || field?.system_mandatory === true
  )
  const mustHave = (name: string) => {
    const field = fieldFor(name)
    if (!canCreate(field)) {
      throw new ZohoSyncError('zoho_layout_configuration', true)
    }
    return field
  }

  mustHave('Mobile')
  mustHave('Description')
  mustHave('Last_Name')

  const fullName = enquiry.full_name.trim()
  const nameParts = fullName.split(/\s+/).filter(Boolean)
  if (!fullName || nameParts.length === 0 || !enquiry.mobile_number) {
    throw new ZohoSyncError('zoho_invalid_lead_data', true)
  }

  const lead: Record<string, unknown> = {
    Last_Name: fullName,
    Mobile: enquiry.mobile_number,
    Description: createDescription(enquiry),
    Layout: { id: config.leadsLayoutId },
  }
  const firstNameField = fieldFor('First_Name')
  if (firstNameField && canCreate(firstNameField)) {
    if (nameParts.length > 1) {
      lead.First_Name = nameParts[0]
      lead.Last_Name = nameParts.slice(1).join(' ')
    } else if (required(firstNameField)) {
      lead.First_Name = fullName
    }
  } else if (required(firstNameField)) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }

  if (enquiry.email) {
    if (!canCreate(fieldFor('Email'))) throw new ZohoSyncError('zoho_layout_configuration', true)
    lead.Email = enquiry.email
  }

  const companyField = fieldFor('Company')
  if (required(companyField)) {
    if (!canCreate(companyField)) throw new ZohoSyncError('zoho_layout_configuration', true)
    lead.Company = 'Individual Traveller'
  }

  const sourceField = fieldFor('Lead_Source')
  if (sourceField && canCreate(sourceField) && picklistValues(sourceField).includes('Website')) {
    lead.Lead_Source = 'Website'
  } else if (required(sourceField)) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }

  const statusField = fieldFor('Lead_Status')
  if (statusField && canCreate(statusField) && picklistValues(statusField).includes('Not Contacted')) {
    lead.Lead_Status = 'Not Contacted'
  } else if (required(statusField)) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }

  const mappedFields = new Set(Object.keys(lead).filter((key) => key !== 'Layout'))
  const allFieldsByName = new Map(
    fieldsMetadata
      .filter((field) => normalizedFieldName(field).length > 0)
      .map((field) => [normalizedFieldName(field), field]),
  )
  for (const field of layoutFields) {
    const name = normalizedFieldName(field)
    allFieldsByName.set(name, combineFieldMetadata(allFieldsByName.get(name), field)!)
  }
  if ([...allFieldsByName.entries()].some(([name, field]) => (
    required(field)
    && (!layoutFieldsByName.has(name) || !canCreate(field) || !mappedFields.has(name))
  ))) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  return lead
}

export function validateZohoLayout(
  layout: ZohoLeadLayout,
  fieldsMetadata: ZohoLeadField[],
  config: Pick<ZohoSyncConfig, 'leadsLayoutId'>,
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
  }, layout, fieldsMetadata, config)
}

export function calculateRetryAt(attemptCount: number, now = Date.now(), random = Math.random) {
  const exponentialDelay = Math.min(MAX_RETRY_DELAY_MS, 30_000 * (2 ** Math.max(0, attemptCount - 1)))
  const jitter = 0.8 + random() * 0.4
  return new Date(now + Math.min(MAX_RETRY_DELAY_MS, Math.round(exponentialDelay * jitter))).toISOString()
}

type ZohoSyncDependencies = {
  config: ZohoSyncConfig
  store: ZohoSyncStore
  zoho: ZohoSyncClient
  now?: () => number
  random?: () => number
}

function createZohoSyncProcessor(dependencies: ZohoSyncDependencies) {
  const { config, store, zoho } = dependencies

  async function loadZohoMetadata() {
    const accessToken = await zoho.refreshAccessToken()
    const [layouts, fields] = await Promise.all([
      zoho.getLeadLayouts(accessToken),
      zoho.getLeadFields(accessToken),
    ])
    let layout = layouts.find((candidate) => candidate.id === config.leadsLayoutId)
    if (!layout) throw new ZohoSyncError('zoho_layout_configuration', true)
    if (!hasCompleteLayoutFields(layout)) {
      layout = await zoho.getLeadLayout(accessToken, config.leadsLayoutId)
    }
    validateZohoLayout(layout, fields, config)
    return { accessToken, layout, fields }
  }

  async function failClaimedEnquiry(
    enquiry: ZohoEnquiry,
    claimToken: string,
    failure: ZohoSyncError,
  ) {
    const terminal = failure.permanent || enquiry.crm_attempt_count >= ZOHO_MAX_ATTEMPTS
    const saved = await store.markFailed({
      enquiryId: enquiry.id,
      claimToken,
      errorCode: failure.code,
      permanent: terminal,
      nextAttemptAt: terminal
        ? null
        : calculateRetryAt(enquiry.crm_attempt_count, dependencies.now?.() ?? Date.now(), dependencies.random),
    })
    return { saved, terminal }
  }

  async function processClaimedEnquiries(
    claimed: ZohoEnquiry[],
    claimToken: string,
    mode: string,
  ) {
    if (claimed.length === 0) {
      return jsonResponse({
        accepted: true,
        mode,
        claimed: 0,
        synced: 0,
        retrying: 0,
        failed: 0,
        unresolved: 0,
        manualReconciliationRequired: 0,
      }, 200)
    }

    let accessToken: string
    let layout: ZohoLeadLayout
    let fields: ZohoLeadField[]
    try {
      ({ accessToken, layout, fields } = await loadZohoMetadata())
    } catch (error) {
      const failure = error instanceof ZohoSyncError
        ? error
        : new ZohoSyncError('zoho_network_error', false)
      let retrying = 0
      let failed = 0
      let unresolved = 0
      let manualReconciliationRequired = 0
      for (const enquiry of claimed) {
        try {
          const result = await failClaimedEnquiry(enquiry, claimToken, failure)
          if (!result.saved) {
            unresolved += 1
            manualReconciliationRequired += 1
          } else if (result.terminal) {
            failed += 1
          } else {
            retrying += 1
          }
        } catch {
          unresolved += 1
          manualReconciliationRequired += 1
        }
      }
      return jsonResponse({
        error: 'zoho_preflight_failed',
        claimed: claimed.length,
        retrying,
        failed,
        unresolved,
        manualReconciliationRequired,
      }, 503)
    }

    let synced = 0
    let retrying = 0
    let failed = 0
    let unresolved = 0
    let manualReconciliationRequired = 0
    for (const enquiry of claimed) {
      let zohoLeadId: string
      let lead: Record<string, unknown>
      try {
        lead = mapEnquiryToZohoLead(enquiry, layout, fields, config)
      } catch (error) {
        const failure = error instanceof ZohoSyncError
          ? error
          : new ZohoSyncError('zoho_invalid_lead_data', true)
        try {
          const { saved, terminal } = await failClaimedEnquiry(enquiry, claimToken, failure)
          if (!saved) unresolved += 1
          else if (terminal) failed += 1
          else retrying += 1
        } catch {
          unresolved += 1
        }
        continue
      }

      try {
        const started = await store.markCreationStarted({ enquiryId: enquiry.id, claimToken })
        if (!started) {
          unresolved += 1
          continue
        }
      } catch {
        unresolved += 1
        continue
      }

      try {
        zohoLeadId = await zoho.createLead(accessToken, lead)
      } catch (error) {
        const failure = classifyLeadCreateFailure(error)
        try {
          const { saved, terminal } = await failClaimedEnquiry(enquiry, claimToken, failure)
          if (!saved) unresolved += 1
          else if (terminal) failed += 1
          else retrying += 1
          if (failure.code === 'zoho_response_unconfirmed') {
            manualReconciliationRequired += 1
          }
        } catch {
          unresolved += 1
          if (failure.code === 'zoho_response_unconfirmed') manualReconciliationRequired += 1
        }
        continue
      }

      try {
        const saved = await store.markSynced({ enquiryId: enquiry.id, claimToken, zohoLeadId })
        if (saved) synced += 1
        else {
          unresolved += 1
          manualReconciliationRequired += 1
        }
      } catch {
        unresolved += 1
        manualReconciliationRequired += 1
      }
    }

    return jsonResponse({
      accepted: true,
      mode,
      claimed: claimed.length,
      synced,
      retrying,
      failed,
      unresolved,
      manualReconciliationRequired,
    }, 200)
  }

  return { loadZohoMetadata, processClaimedEnquiries }
}

export function createZohoSyncHandler(dependencies: ZohoSyncDependencies) {
  const { config, store } = dependencies
  const processor = createZohoSyncProcessor(dependencies)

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

    if (parsed.mode === 'batch') return jsonResponse({ error: 'batch_sync_disabled' }, 403)
    if (parsed.enquiryIds.some((id) => !config.allowedEnquiryIds.has(id))) {
      return jsonResponse({ error: 'enquiry_id_not_allowlisted' }, 403)
    }

    if (parsed.mode === 'dry_run') {
      try {
        const { layout, fields } = await processor.loadZohoMetadata()
        const enquiries = await store.getPendingEnquiries(parsed.enquiryIds!)
        if (enquiries.length !== parsed.enquiryIds!.length) {
          return jsonResponse({ error: 'selected_enquiries_unavailable' }, 404)
        }
        const results = enquiries.map((enquiry) => {
          try {
            const lead = mapEnquiryToZohoLead(enquiry, layout, fields, config)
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
        enquiryIds: parsed.enquiryIds,
        createdAfter: null,
        limit: parsed.limit,
      })
    } catch {
      return jsonResponse({ error: 'enquiry_claim_failed' }, 503)
    }

    return processor.processClaimedEnquiries(claimed, claimToken, parsed.mode)
  }
}

function parseAutomaticRequest(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  const keys = Object.keys(body)
  if (body.mode === 'recover' && keys.length === 1) {
    return { mode: 'recover' as const, enquiryIds: null as string[] | null, limit: ZOHO_MAX_BATCH_SIZE }
  }
  if (body.mode === 'trigger'
    && keys.length === 2
    && typeof body.enquiryId === 'string'
    && UUID_PATTERN.test(body.enquiryId)) {
    return {
      mode: 'trigger' as const,
      enquiryIds: [body.enquiryId.toLowerCase()],
      limit: 1,
    }
  }
  return null
}

export function createZohoAutomaticSyncHandler(dependencies: ZohoSyncDependencies & {
  store: ZohoAutomaticSyncStore
  automaticInvocationSecret: string
}) {
  const { store, automaticInvocationSecret } = dependencies
  const processor = createZohoSyncProcessor(dependencies)

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405)
    const authorization = request.headers.get('authorization') ?? ''
    const suppliedSecret = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (suppliedSecret.length < 32
      || suppliedSecret.length > 512
      || !fixedTimeStringEquals(suppliedSecret, automaticInvocationSecret)) {
      return jsonResponse({ error: 'unauthorized' }, 401)
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
      return jsonResponse({ error: 'content_type_must_be_json' }, 415)
    }

    const parsed = parseAutomaticRequest(await readJsonBody(request))
    if (!parsed) return jsonResponse({ error: 'invalid_request' }, 400)

    let boundary: string | null
    try {
      boundary = await store.getAutomaticSyncBoundary()
    } catch {
      return jsonResponse({ error: 'automatic_sync_configuration_unavailable' }, 503)
    }
    if (!boundary) return jsonResponse({ accepted: true, enabled: false, claimed: 0 }, 200)

    const claimToken = crypto.randomUUID()
    let claimed: ZohoEnquiry[]
    try {
      claimed = await store.claimPending({
        claimToken,
        enquiryIds: parsed.enquiryIds,
        createdAfter: boundary,
        limit: parsed.limit,
      })
    } catch {
      return jsonResponse({ error: 'enquiry_claim_failed' }, 503)
    }

    return processor.processClaimedEnquiries(claimed, claimToken, `automatic_${parsed.mode}`)
  }
}
