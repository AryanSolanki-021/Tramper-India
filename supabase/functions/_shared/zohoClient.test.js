import { describe, expect, it, vi } from 'vitest'
import { createZohoClient } from './zohoClient.ts'

const config = {
  clientId: 'demo-client',
  clientSecret: 'demo-secret',
  refreshToken: 'demo-refresh-token',
  apiDomain: 'https://www.zohoapis.in',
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

  it('rejects credentials configured for a different Zoho API region', () => {
    expect(() => createZohoClient({ ...config, apiDomain: 'https://www.zohoapis.com' }))
      .toThrow('invalid_configuration')
  })
})
