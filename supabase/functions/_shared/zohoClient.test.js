import { describe, expect, it, vi } from 'vitest'
import { createZohoClient } from './zohoClient.ts'

const config = {
  clientId: 'demo-client',
  clientSecret: 'demo-secret',
  refreshToken: 'demo-refresh-token',
  apiDomain: 'https://www.zohoapis.in',
}
const TOKEN_ENCRYPTION_KEY = 'synthetic-token-encryption-key-with-at-least-32-chars'

function makeTokenCacheStore(now = Date.now, initialCache = null) {
  let cached = initialCache
  let lease = null
  return {
    get cached() { return cached },
    getOrClaimZohoTokenRefresh: vi.fn(async (claimToken) => {
      if (cached && Date.parse(cached.expiresAt) > now() + 120_000) {
        return { state: 'cached', ...cached }
      }
      if (lease && lease.expiresAt > now()) return { state: 'waiting' }
      lease = { claimToken, expiresAt: now() + 30_000 }
      return { state: 'acquired' }
    }),
    saveZohoAccessToken: vi.fn(async ({ claimToken, encryptedToken, expiresAt }) => {
      if (lease?.claimToken !== claimToken || lease.expiresAt <= now()) return false
      cached = { encryptedToken, expiresAt }
      lease = null
      return true
    }),
    releaseZohoTokenRefresh: vi.fn(async (claimToken) => {
      if (lease?.claimToken === claimToken) lease = null
    }),
    invalidateZohoAccessToken: vi.fn(async (encryptedToken) => {
      if (cached?.encryptedToken === encryptedToken) cached = null
    }),
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('Zoho API client', () => {
  it('creates a Lead with POST /Leads and no custom duplicate key', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'access-token' }))
      .mockResolvedValueOnce(jsonResponse({
        layouts: [{ id: 'layout-id', status: 'active' }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        fields: [{ api_name: 'Last_Name', custom_field: false }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: [{ status: 'success', code: 'SUCCESS', details: { id: '5712345678901234567' } }],
      }))
    const client = createZohoClient(config, fetcher)

    const token = await client.refreshAccessToken()
    await client.getLeadLayouts(token)
    await client.getLeadFields(token)
    const lead = {
      Last_Name: 'Sharma',
      Mobile: '+919876543210',
      Description: 'Enquiry reference: f7aa1b22-dc23-4d34-a5b6-123456789abc',
      Layout: { id: 'layout-id' },
    }
    const leadId = await client.createLead(token, lead)

    expect(leadId).toBe('5712345678901234567')
    expect(fetcher.mock.calls[1][0]).toBe('https://www.zohoapis.in/crm/v8/settings/layouts?module=Leads')
    expect(fetcher.mock.calls[2][0]).toBe('https://www.zohoapis.in/crm/v8/settings/fields?module=Leads')
    const createCall = fetcher.mock.calls[3]
    expect(createCall[0]).toBe('https://www.zohoapis.in/crm/v8/Leads')
    expect(createCall[1].method).toBe('POST')
    const requestBody = JSON.parse(createCall[1].body)
    expect(requestBody).toEqual({ data: [lead], trigger: [] })
    expect(requestBody.data[0]).not.toHaveProperty('Supabase_Enquiry_ID')
    expect(requestBody).not.toHaveProperty('duplicate_check_fields')
  })

  it('treats a Zoho validation response as a definite terminal rejection', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      data: [{ status: 'error', code: 'INVALID_DATA' }],
    }, 400))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_invalid_lead_data',
        permanent: true,
      })
  })

  it('classifies OAuth scope errors as authentication failures', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      data: [{ status: 'error', code: 'OAUTH_SCOPE_MISMATCH' }],
    }, 400))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_auth_failed',
        permanent: true,
      })
  })

  it('classifies a Zoho permission rejection as an authentication failure', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      data: [{ status: 'error', code: 'NO_PERMISSION' }],
    }, 403))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_auth_failed',
        permanent: true,
      })
  })

  it('treats a timeout after sending the create request as ambiguous', async () => {
    const fetcher = vi.fn().mockRejectedValue(new DOMException('request timed out', 'TimeoutError'))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_response_unconfirmed',
        permanent: true,
      })
  })

  it('classifies Zoho TOO_MANY_REQUESTS as a definitive retryable rejection', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      code: 'TOO_MANY_REQUESTS',
    }, 429))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_rate_limited',
        permanent: false,
      })
  })

  it('does not trust a rate-limit code that conflicts with a successful record result', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      data: [{
        status: 'success',
        code: 'TOO_MANY_REQUESTS',
        details: { id: '5712345678901234567' },
      }],
    }, 207))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_response_unconfirmed',
        permanent: true,
      })
  })

  it('does not infer a definite rejection from HTTP 429 alone', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({ message: 'Too many requests' }, 429))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_response_unconfirmed',
        permanent: true,
      })
  })

  it('treats an unknown HTTP 207 record outcome as ambiguous', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      data: [{ status: 'error', code: 'UNRECOGNIZED_RESPONSE' }],
    }, 207))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_response_unconfirmed',
        permanent: true,
      })
  })

  it.each([
    ['missing ID', { data: [{ status: 'success', code: 'SUCCESS', details: {} }] }],
    ['invalid ID', { data: [{ status: 'success', code: 'SUCCESS', details: { id: 'not-a-zoho-id' } }] }],
  ])('treats a successful response with %s as ambiguous', async (_label, payload) => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(payload))
    const client = createZohoClient(config, fetcher)

    await expect(client.createLead('access-token', { Last_Name: 'Sharma' }))
      .rejects.toMatchObject({
        code: 'zoho_response_unconfirmed',
        permanent: true,
      })
  })

  it('parses layout field details from the list-layouts response', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      layouts: [{
        id: 'layout-id',
        status: 'active',
        sections: [{
          fields: [{
            api_name: 'Last_Name',
            required: true,
            system_mandatory: true,
            custom_field: false,
            operation_type: { api_create: true },
            pick_list_values: [],
          }],
        }],
      }],
    }))
    const client = createZohoClient(config, fetcher)

    await expect(client.getLeadLayouts('access-token')).resolves.toEqual([{
      id: 'layout-id',
      status: 'active',
      sections: [{
        fields: [{
          api_name: 'Last_Name',
          required: true,
          system_mandatory: true,
          custom_field: false,
          operation_type: { api_create: true },
          pick_list_values: [],
          read_only: undefined,
          field_read_only: undefined,
        }],
      }],
    }])
    expect(fetcher.mock.calls[0][0]).toBe('https://www.zohoapis.in/crm/v8/settings/layouts?module=Leads')
  })

  it('fetches a specific layout when the list response omits section details', async () => {
    const layout = {
      id: '1234567890123456789',
      status: 'active',
      sections: [{ fields: [{ api_name: 'Last_Name', required: true }] }],
    }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ layouts: [{ id: layout.id, status: 'active' }] }))
      .mockResolvedValueOnce(jsonResponse({ layouts: [layout] }))
    const client = createZohoClient(config, fetcher)

    const [listed] = await client.getLeadLayouts('access-token')
    await expect(client.getLeadLayout('access-token', listed.id)).resolves.toMatchObject(layout)
    expect(fetcher.mock.calls[1][0]).toBe(
      'https://www.zohoapis.in/crm/v8/settings/layouts/1234567890123456789?module=Leads',
    )
  })

  it('allows retrying metadata network failures before any Lead request', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('temporary network failure'))
    const client = createZohoClient(config, fetcher)

    await expect(client.getLeadFields('access-token'))
      .rejects.toMatchObject({
        code: 'zoho_network_error',
        permanent: false,
      })
  })

  it('classifies invalid OAuth grants as terminal authentication failures', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 401))
    const client = createZohoClient(config, fetcher)

    await expect(client.refreshAccessToken())
      .rejects.toMatchObject({
        code: 'zoho_auth_failed',
        permanent: true,
      })
  })

  it('reuses an encrypted access token across client instances until the safety margin', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      access_token: 'private-access-token',
      expires_in_sec: 3600,
    }))
    const firstClient = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const secondClient = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)

    await expect(firstClient.refreshAccessToken()).resolves.toBe('private-access-token')
    await expect(secondClient.refreshAccessToken()).resolves.toBe('private-access-token')

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(tokenCacheStore.cached.encryptedToken).not.toContain('private-access-token')
    expect(tokenCacheStore.cached.expiresAt).toBeTruthy()
  })

  it('coordinates concurrent refreshes from separate clients through the shared cache lease', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return jsonResponse({ access_token: 'private-concurrent-token', expires_in_sec: 3600 })
    })
    const makeClient = () => createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)

    const tokens = await Promise.all([
      makeClient().refreshAccessToken(),
      makeClient().refreshAccessToken(),
    ])

    expect(tokens).toEqual(['private-concurrent-token', 'private-concurrent-token'])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('refreshes rather than reusing a token inside the expiry safety margin', async () => {
    const now = Date.now()
    const tokenCacheStore = makeTokenCacheStore(() => now, {
      encryptedToken: 'stale-encrypted-token',
      expiresAt: new Date(now + 60_000).toISOString(),
    })
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({
      access_token: 'fresh-access-token',
      expires_in_sec: 3600,
    }))
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
      now: () => now,
    }, fetcher)

    await expect(client.refreshAccessToken()).resolves.toBe('fresh-access-token')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(tokenCacheStore.cached.expiresAt).toBeTruthy()
  })

  it.each([
    ['INVALID_TOKEN', { data: [{ status: 'error', code: 'INVALID_TOKEN' }] }],
    ['INVALID_OAUTHTOKEN', { code: 'INVALID_OAUTHTOKEN', status: 'error' }],
  ])('refreshes once when Zoho rejects a cached token with %s', async (_code, rejection) => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        access_token: 'expired-at-zoho-token',
        expires_in_sec: 3600,
      }))
      .mockResolvedValueOnce(jsonResponse(rejection, 401))
      .mockResolvedValueOnce(jsonResponse({
        access_token: 'fresh-access-token',
        expires_in_sec: 3600,
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: [{ status: 'success', code: 'SUCCESS', details: { id: '5712345678901234567' } }],
      }))
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)

    const rejectedToken = await client.refreshAccessToken()
    const rejectedCiphertext = tokenCacheStore.cached.encryptedToken
    await expect(client.createLead(rejectedToken, { Last_Name: 'Synthetic Traveller' }))
      .resolves.toBe('5712345678901234567')
    await expect(client.refreshAccessToken()).resolves.toBe('fresh-access-token')
    expect(tokenCacheStore.invalidateZohoAccessToken).toHaveBeenCalledWith(rejectedCiphertext)
    expect(fetcher).toHaveBeenCalledTimes(4)
    expect(fetcher.mock.calls[1][1].headers.Authorization).toBe(`Zoho-oauthtoken ${rejectedToken}`)
    expect(fetcher.mock.calls[3][1].headers.Authorization).toBe('Zoho-oauthtoken fresh-access-token')
  })

  it('coordinates concurrent invalid-token responses through the shared refresh lease', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    let oauthRefreshes = 0
    const fetcher = vi.fn(async (url, options) => {
      if (url === 'https://accounts.zoho.in/oauth/v2/token') {
        oauthRefreshes += 1
        await new Promise((resolve) => setTimeout(resolve, 20))
        return jsonResponse({
          access_token: oauthRefreshes === 1 ? 'old-concurrent-token' : 'fresh-concurrent-token',
          expires_in_sec: 3600,
        })
      }
      if (options.headers.Authorization === 'Zoho-oauthtoken old-concurrent-token') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return jsonResponse({ code: 'INVALID_OAUTHTOKEN', status: 'error' }, 401)
      }
      return url.includes('/settings/layouts')
        ? jsonResponse({ layouts: [{ id: 'layout-id', status: 'active' }] })
        : jsonResponse({ fields: [] })
    })
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const oldToken = await client.refreshAccessToken()
    const rejectedCiphertext = tokenCacheStore.cached.encryptedToken

    const [layouts, fields] = await Promise.all([
      client.getLeadLayouts(oldToken),
      client.getLeadFields(oldToken),
    ])

    expect(layouts).toEqual([{ id: 'layout-id', status: 'active' }])
    expect(fields).toEqual([])
    expect(oauthRefreshes).toBe(2)
    expect(tokenCacheStore.invalidateZohoAccessToken).toHaveBeenCalledTimes(1)
    expect(tokenCacheStore.invalidateZohoAccessToken).toHaveBeenCalledWith(rejectedCiphertext)
    expect(tokenCacheStore.cached.expiresAt).toBeTruthy()
  })

  it('does not invalidate a newer token installed while a rejected create is in flight', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    let finishRejectedCreate
    const fetcher = vi.fn(async (url) => {
      if (url === 'https://accounts.zoho.in/oauth/v2/token') {
        const accessToken = fetcher.mock.calls.length === 1 ? 'old-inflight-token' : 'newer-cached-token'
        return jsonResponse({ access_token: accessToken, expires_in_sec: 3600 })
      }
      if (url.endsWith('/crm/v8/Leads')) {
        if (!finishRejectedCreate) {
          return new Promise((resolve) => { finishRejectedCreate = resolve })
        }
        return jsonResponse({
          data: [{ status: 'success', code: 'SUCCESS', details: { id: '5712345678901234567' } }],
        })
      }
      throw new Error('Unexpected mocked Zoho request.')
    })
    const firstClient = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const secondClient = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const oldToken = await firstClient.refreshAccessToken()
    const rejectedCiphertext = tokenCacheStore.cached.encryptedToken
    const pendingCreate = firstClient.createLead(oldToken, { Last_Name: 'Synthetic Traveller' })

    await tokenCacheStore.invalidateZohoAccessToken(rejectedCiphertext)
    await expect(secondClient.refreshAccessToken()).resolves.toBe('newer-cached-token')
    const newerCiphertext = tokenCacheStore.cached.encryptedToken
    finishRejectedCreate(jsonResponse({ code: 'INVALID_TOKEN', status: 'error' }, 401))

    await expect(pendingCreate).resolves.toBe('5712345678901234567')
    expect(tokenCacheStore.cached.encryptedToken).toBe(newerCiphertext)
    expect(tokenCacheStore.invalidateZohoAccessToken).toHaveBeenLastCalledWith(rejectedCiphertext)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('stops after one refresh when Zoho rejects the refreshed token too', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'first-token', expires_in_sec: 3600 }))
      .mockResolvedValueOnce(jsonResponse({ code: 'INVALID_TOKEN', status: 'error' }, 401))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'second-token', expires_in_sec: 3600 }))
      .mockResolvedValueOnce(jsonResponse({
        data: [{ status: 'error', code: 'INVALID_OAUTHTOKEN' }],
      }, 401))
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const token = await client.refreshAccessToken()

    await expect(client.createLead(token, { Last_Name: 'Synthetic Traveller' }))
      .rejects.toMatchObject({ code: 'zoho_auth_failed', permanent: true })
    expect(fetcher).toHaveBeenCalledTimes(4)
    expect(tokenCacheStore.invalidateZohoAccessToken).toHaveBeenCalledTimes(2)
  })

  it('does not retry or refresh after an ambiguous Lead creation outcome', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'cached-create-token', expires_in_sec: 3600 }))
      .mockRejectedValueOnce(new DOMException('request timed out', 'TimeoutError'))
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const token = await client.refreshAccessToken()

    await expect(client.createLead(token, { Last_Name: 'Synthetic Traveller' }))
      .rejects.toMatchObject({ code: 'zoho_response_unconfirmed', permanent: true })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(tokenCacheStore.invalidateZohoAccessToken).not.toHaveBeenCalled()
    expect(tokenCacheStore.cached.expiresAt).toBeTruthy()
  })

  it('does not retry an invalid-token code that conflicts with a successful Lead result', async () => {
    const tokenCacheStore = makeTokenCacheStore()
    const fetcher = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'ambiguous-create-token', expires_in_sec: 3600 }))
      .mockResolvedValueOnce(jsonResponse({
        code: 'INVALID_TOKEN',
        data: [{ status: 'success', code: 'SUCCESS', details: { id: '5712345678901234567' } }],
      }, 401))
    const client = createZohoClient({
      ...config,
      tokenCacheStore,
      tokenEncryptionKey: TOKEN_ENCRYPTION_KEY,
    }, fetcher)
    const token = await client.refreshAccessToken()

    await expect(client.createLead(token, { Last_Name: 'Synthetic Traveller' }))
      .rejects.toMatchObject({ code: 'zoho_response_unconfirmed', permanent: true })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(tokenCacheStore.invalidateZohoAccessToken).not.toHaveBeenCalled()
  })

  it('rejects credentials configured for a different Zoho API region', () => {
    expect(() => createZohoClient({ ...config, apiDomain: 'https://www.zohoapis.com' }))
      .toThrow('invalid_configuration')
  })
})
