import {
  ZohoSyncError,
  type ZohoLeadField,
  type ZohoLeadLayout,
  type ZohoSyncClient,
  type ZohoTokenCacheStore,
} from './zohoSync.ts'

const ZOHO_OAUTH_URL = 'https://accounts.zoho.in/oauth/v2/token'
const APPROVED_ZOHO_API_DOMAIN = 'https://www.zohoapis.in'
const ZOHO_TIMEOUT_MS = 10_000
const TOKEN_SAFETY_MARGIN_MS = 120_000
const TOKEN_REFRESH_WAIT_MS = 12_000
const TOKEN_REFRESH_POLL_MS = 200
const ZOHO_ID_PATTERN = /^[0-9]{1,32}$/
const ZOHO_EXPIRED_TOKEN_CODES = new Set(['INVALID_TOKEN', 'INVALID_OAUTHTOKEN'])
const ZOHO_VALIDATION_CODES = new Set([
  'DUPLICATE_DATA',
  'INVALID_DATA',
  'INVALID_MODULE',
  'MANDATORY_NOT_FOUND',
])
const ZOHO_AUTH_CODES = new Set([
  'AUTHENTICATION_FAILURE',
  'AUTHORIZATION_FAILED',
  'NO_PERMISSION',
  'OAUTH_SCOPE_MISMATCH',
])

class InvalidZohoAccessTokenError extends Error {}

export type ZohoClientConfig = {
  clientId: string
  clientSecret: string
  refreshToken: string
  apiDomain: string
  tokenCacheStore?: ZohoTokenCacheStore
  tokenEncryptionKey?: string
  now?: () => number
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytes(value: string) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

function errorForPreflightStatus(status: number) {
  if (status === 401 || status === 403) return new ZohoSyncError('zoho_auth_failed', true)
  if (status === 429) return new ZohoSyncError('zoho_rate_limited', false)
  if (status >= 500 || status === 408) return new ZohoSyncError('zoho_server_error', false)
  return new ZohoSyncError('zoho_layout_configuration', true)
}

function errorForOAuthStatus(status: number) {
  if (status === 429) return new ZohoSyncError('zoho_rate_limited', false)
  if (status >= 500 || status === 408) return new ZohoSyncError('zoho_server_error', false)
  return new ZohoSyncError('zoho_auth_failed', true)
}

function errorCode(payload: Record<string, unknown>) {
  const first = Array.isArray(payload.data) && payload.data.length === 1 ? payload.data[0] : null
  if (first && typeof first === 'object' && typeof (first as Record<string, unknown>).code === 'string') {
    return (first as Record<string, string>).code.toUpperCase()
  }
  return typeof payload.code === 'string' ? payload.code.toUpperCase() : ''
}

function isExplicitExpiredTokenResponse(response: Response, payload: Record<string, unknown>) {
  if (!ZOHO_EXPIRED_TOKEN_CODES.has(errorCode(payload))) return false
  const records = Array.isArray(payload.data) ? payload.data : []
  if (records.some((record) => isRecord(record) && record.status === 'success')) return false
  const first = records.length === 1 ? records[0] : null
  return !response.ok
    || payload.status === 'error'
    || (isRecord(first) && first.status === 'error')
    || !Array.isArray(payload.data)
    || payload.data.length === 0
}

function responseUnconfirmed() {
  return new ZohoSyncError('zoho_response_unconfirmed', true)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseField(value: unknown): ZohoLeadField | null {
  if (!isRecord(value) || typeof value.api_name !== 'string') return null
  const operationType = isRecord(value.operation_type) ? value.operation_type : null
  return {
    api_name: value.api_name,
    required: typeof value.required === 'boolean' ? value.required : undefined,
    read_only: typeof value.read_only === 'boolean' ? value.read_only : undefined,
    field_read_only: typeof value.field_read_only === 'boolean' ? value.field_read_only : undefined,
    custom_field: typeof value.custom_field === 'boolean' ? value.custom_field : undefined,
    system_mandatory: typeof value.system_mandatory === 'boolean' ? value.system_mandatory : undefined,
    operation_type: operationType
      ? { api_create: typeof operationType.api_create === 'boolean' ? operationType.api_create : undefined }
      : undefined,
    pick_list_values: Array.isArray(value.pick_list_values) ? value.pick_list_values : undefined,
  }
}

function parseLayout(value: unknown): ZohoLeadLayout | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null
  if (value.sections !== undefined && !Array.isArray(value.sections)) return null
  const sections = Array.isArray(value.sections)
    ? value.sections.map((section) => {
      if (!isRecord(section)) return null
      if (section.fields !== undefined && !Array.isArray(section.fields)) return null
      const fields = Array.isArray(section.fields) ? section.fields.map(parseField) : undefined
      if (fields?.some((field) => field === null)) return null
      return { fields: fields as ZohoLeadField[] | undefined }
    })
    : undefined
  if (sections?.some((section) => section === null)) return null
  return {
    id: value.id,
    status: typeof value.status === 'string' ? value.status : undefined,
    sections: sections as Array<{ fields?: ZohoLeadField[] }> | undefined,
  }
}

function parseLayouts(value: unknown): ZohoLeadLayout[] {
  if (!Array.isArray(value)) throw new ZohoSyncError('zoho_layout_configuration', true)
  const layouts = value.map(parseLayout)
  if (layouts.some((layout) => layout === null)) {
    throw new ZohoSyncError('zoho_layout_configuration', true)
  }
  return layouts as ZohoLeadLayout[]
}

export function createZohoClient(
  config: ZohoClientConfig,
  fetcher: typeof fetch = fetch,
): ZohoSyncClient {
  if (config.apiDomain !== APPROVED_ZOHO_API_DOMAIN) throw new Error('invalid_configuration')
  if ((config.tokenCacheStore && !config.tokenEncryptionKey)
    || (config.tokenEncryptionKey && config.tokenEncryptionKey.length < 32)) {
    throw new Error('invalid_configuration')
  }

  const now = config.now ?? Date.now
  const tokenEncryptionKey = config.tokenEncryptionKey ?? ''
  const encryptedTokenByAccessToken = new Map<string, string>()
  const invalidationByAccessToken = new Map<string, Promise<void>>()

  async function encryptionKey() {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(tokenEncryptionKey),
    )
    return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
  }

  async function encryptAccessToken(token: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      await encryptionKey(),
      new TextEncoder().encode(token),
    )
    return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(encrypted))}`
  }

  async function decryptAccessToken(encryptedToken: string) {
    const [encodedIv, encodedCiphertext, extra] = encryptedToken.split('.')
    if (!encodedIv || !encodedCiphertext || extra !== undefined) throw new Error('invalid_token_cache')
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(encodedIv) },
      await encryptionKey(),
      base64ToBytes(encodedCiphertext),
    )
    return new TextDecoder('utf-8', { fatal: true }).decode(decrypted)
  }

  async function getMetadata(url: string, token: string) {
    let response: Response
    try {
      response = await fetcher(url, {
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
        signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
      })
    } catch {
      throw new ZohoSyncError('zoho_network_error', false)
    }

    let payload: Record<string, unknown>
    try {
      payload = await response.json() as Record<string, unknown>
    } catch {
      if (!response.ok) throw errorForPreflightStatus(response.status)
      throw new ZohoSyncError('zoho_layout_configuration', true)
    }
    if (isExplicitExpiredTokenResponse(response, payload)) {
      throw new InvalidZohoAccessTokenError()
    }
    if (!response.ok) throw errorForPreflightStatus(response.status)
    return payload
  }

  async function requestAccessToken() {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
    })
    let response: Response
    try {
      response = await fetcher(ZOHO_OAUTH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
      })
    } catch {
      throw new ZohoSyncError('zoho_network_error', false)
    }

    if (!response.ok) throw errorForOAuthStatus(response.status)
    let payload: Record<string, unknown>
    try {
      payload = await response.json() as Record<string, unknown>
    } catch {
      throw new ZohoSyncError('zoho_auth_failed', true)
    }
    if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
      throw new ZohoSyncError('zoho_auth_failed', true)
    }
    if (typeof payload.api_domain === 'string') {
      try {
        if (new URL(payload.api_domain).origin !== config.apiDomain) {
          throw new ZohoSyncError('zoho_auth_failed', true)
        }
      } catch {
        throw new ZohoSyncError('zoho_auth_failed', true)
      }
    }
    const rawLifetime = payload.expires_in_sec ?? payload.expires_in
    const lifetimeSeconds = typeof rawLifetime === 'number'
      ? rawLifetime
      : typeof rawLifetime === 'string' && /^\d+$/.test(rawLifetime)
        ? Number(rawLifetime)
        : NaN
    return {
      accessToken: payload.access_token,
      expiresAt: Number.isFinite(lifetimeSeconds) && lifetimeSeconds > 0
        ? new Date(now() + lifetimeSeconds * 1000).toISOString()
        : null,
    }
  }

  async function refreshAccessToken() {
    const cache = config.tokenCacheStore
    if (!cache) return (await requestAccessToken()).accessToken

    const deadline = Date.now() + TOKEN_REFRESH_WAIT_MS
    while (Date.now() < deadline) {
      const claimToken = crypto.randomUUID()
      const claim = await cache.getOrClaimZohoTokenRefresh(claimToken)
      if (claim.state === 'cached') {
        const expiry = Date.parse(claim.expiresAt)
        if (Number.isFinite(expiry) && expiry > now() + TOKEN_SAFETY_MARGIN_MS) {
          try {
            const accessToken = await decryptAccessToken(claim.encryptedToken)
            encryptedTokenByAccessToken.set(accessToken, claim.encryptedToken)
            return accessToken
          } catch {
            await cache.invalidateZohoAccessToken(claim.encryptedToken)
            continue
          }
        }
        await cache.invalidateZohoAccessToken(claim.encryptedToken)
        continue
      }

      if (claim.state === 'waiting') {
        await new Promise((resolve) => setTimeout(resolve, TOKEN_REFRESH_POLL_MS))
        continue
      }

      let saved = false
      try {
        const refreshed = await requestAccessToken()
        if (!refreshed.expiresAt
          || Date.parse(refreshed.expiresAt) <= now() + TOKEN_SAFETY_MARGIN_MS) {
          throw new ZohoSyncError('zoho_auth_failed', true)
        }
        const encryptedToken = await encryptAccessToken(refreshed.accessToken)
        saved = await cache.saveZohoAccessToken({
          claimToken,
          encryptedToken,
          expiresAt: refreshed.expiresAt,
        })
        if (!saved) throw new ZohoSyncError('zoho_network_error', false)
        encryptedTokenByAccessToken.set(refreshed.accessToken, encryptedToken)
        return refreshed.accessToken
      } finally {
        if (!saved) {
          try {
            await cache.releaseZohoTokenRefresh(claimToken)
          } catch {
            console.error('Zoho token refresh lease release failed.')
          }
        }
      }
    }
    throw new ZohoSyncError('zoho_network_error', false)
  }

  async function invalidateRejectedAccessToken(accessToken: string) {
    const pending = invalidationByAccessToken.get(accessToken)
    if (pending) {
      await pending
      return
    }

    const encryptedToken = encryptedTokenByAccessToken.get(accessToken)
    if (!encryptedToken || !config.tokenCacheStore) return

    const invalidation = config.tokenCacheStore.invalidateZohoAccessToken(encryptedToken)
    invalidationByAccessToken.set(accessToken, invalidation)
    try {
      await invalidation
    } finally {
      invalidationByAccessToken.delete(accessToken)
      encryptedTokenByAccessToken.delete(accessToken)
    }
  }

  async function withAccessTokenRetry<T>(
    accessToken: string,
    operation: (token: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await operation(accessToken)
    } catch (error) {
      if (!(error instanceof InvalidZohoAccessTokenError)) throw error
    }

    await invalidateRejectedAccessToken(accessToken)
    const refreshedToken = await refreshAccessToken()
    if (refreshedToken === accessToken) {
      throw new ZohoSyncError('zoho_auth_failed', true)
    }

    try {
      return await operation(refreshedToken)
    } catch (error) {
      if (!(error instanceof InvalidZohoAccessTokenError)) throw error
      await invalidateRejectedAccessToken(refreshedToken)
      throw new ZohoSyncError('zoho_auth_failed', true)
    }
  }

  return {
    refreshAccessToken,

    async getLeadLayouts(token: string): Promise<ZohoLeadLayout[]> {
      return withAccessTokenRetry(token, async (accessToken) => {
        const payload = await getMetadata(
          `${config.apiDomain}/crm/v8/settings/layouts?module=Leads`,
          accessToken,
        )
        return parseLayouts(payload.layouts)
      })
    },

    async getLeadLayout(token: string, layoutId: string): Promise<ZohoLeadLayout> {
      if (!ZOHO_ID_PATTERN.test(layoutId)) throw new ZohoSyncError('zoho_layout_configuration', true)
      return withAccessTokenRetry(token, async (accessToken) => {
        const payload = await getMetadata(
          `${config.apiDomain}/crm/v8/settings/layouts/${encodeURIComponent(layoutId)}?module=Leads`,
          accessToken,
        )
        const layout = parseLayouts(payload.layouts).find((candidate) => candidate.id === layoutId)
        if (!layout) throw new ZohoSyncError('zoho_layout_configuration', true)
        return layout
      })
    },

    async getLeadFields(token: string): Promise<ZohoLeadField[]> {
      return withAccessTokenRetry(token, async (accessToken) => {
        const payload = await getMetadata(
          `${config.apiDomain}/crm/v8/settings/fields?module=Leads`,
          accessToken,
        )
        if (!Array.isArray(payload.fields)) {
          throw new ZohoSyncError('zoho_layout_configuration', true)
        }
        const fields = payload.fields.map(parseField)
        if (fields.some((field) => field === null)) {
          throw new ZohoSyncError('zoho_layout_configuration', true)
        }
        return fields as ZohoLeadField[]
      })
    },

    async createLead(token: string, lead: Record<string, unknown>) {
      return withAccessTokenRetry(token, async (accessToken) => {
        let response: Response
        try {
          response = await fetcher(`${config.apiDomain}/crm/v8/Leads`, {
            method: 'POST',
            headers: {
              Authorization: `Zoho-oauthtoken ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ data: [lead], trigger: [] }),
            signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS),
          })
        } catch {
          throw responseUnconfirmed()
        }

        if (response.status === 408 || response.status >= 500) throw responseUnconfirmed()

        let payload: Record<string, unknown>
        try {
          payload = await response.json() as Record<string, unknown>
        } catch {
          throw responseUnconfirmed()
        }

        const first = Array.isArray(payload.data)
          && payload.data.length === 1
          && isRecord(payload.data[0])
          ? payload.data[0]
          : undefined
        const code = errorCode(payload)
        const noRecordOutcome = !Array.isArray(payload.data) || payload.data.length === 0
        const explicitError = noRecordOutcome || first?.status === 'error'
        if (isExplicitExpiredTokenResponse(response, payload)) {
          throw new InvalidZohoAccessTokenError()
        }
        if (code === 'TOO_MANY_REQUESTS') {
          const recordRejected = first?.status === 'error' && first.code === 'TOO_MANY_REQUESTS'
          const topLevelRejected = noRecordOutcome
            && payload.code === 'TOO_MANY_REQUESTS'
            && response.status === 429
          if (recordRejected || topLevelRejected) {
            throw new ZohoSyncError('zoho_rate_limited', false)
          }
          throw responseUnconfirmed()
        }
        if (explicitError && ZOHO_AUTH_CODES.has(code)) {
          throw new ZohoSyncError('zoho_auth_failed', true)
        }
        if (explicitError && ZOHO_VALIDATION_CODES.has(code)) {
          throw new ZohoSyncError('zoho_invalid_lead_data', true)
        }
        if (response.status === 429) throw responseUnconfirmed()
        if (!response.ok && response.status !== 207) throw responseUnconfirmed()

        if (first?.status !== 'success' || first.code !== 'SUCCESS') throw responseUnconfirmed()

        const details = first.details && typeof first.details === 'object'
          ? first.details as Record<string, unknown>
          : null
        const id = details?.id ?? first.id
        if ((typeof id !== 'string' && typeof id !== 'number') || !ZOHO_ID_PATTERN.test(String(id))) {
          throw responseUnconfirmed()
        }
        return String(id)
      })
    },
  }
}
