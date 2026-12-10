import { beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: { from: vi.fn() },
}))

vi.mock('../lib/supabase', () => ({ supabase: supabaseMock }))

import {
  buildTelephoneHref,
  buildWhatsAppUrl,
  companySettingsErrorMessage,
  fetchCompanySettings,
  isSafeHttpsUrl,
  saveCompanySettings,
} from './companySettingsService'

const validSettings = {
  companyName: 'TRAMPER India',
  contactEmail: 'contact@tramper.in',
  contactPhone: '+14155552671',
  whatsappNumber: '+919876543210',
  officeAddress: '1 Travel Street',
  instagramUrl: 'https://instagram.com/tramper',
  facebookUrl: '',
  youtubeUrl: '',
}

describe('company settings service', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('loads the public company fields without selecting private audit data', async () => {
    const row = {
      id: 1,
      company_name: 'TRAMPER India',
      contact_email: 'contact@tramper.in',
      contact_phone: '+14155552671',
      whatsapp_number: '+919876543210',
      office_address: '1 Travel Street',
      instagram_url: 'https://instagram.com/tramper',
      facebook_url: null,
      youtube_url: null,
    }
    const maybeSingle = vi.fn().mockResolvedValue({ data: row, error: null })
    const eq = vi.fn(() => ({ maybeSingle }))
    const select = vi.fn(() => ({ eq }))
    supabaseMock.from.mockReturnValue({ select })

    await expect(fetchCompanySettings()).resolves.toEqual({
      companyName: 'TRAMPER India',
      contactEmail: 'contact@tramper.in',
      contactPhone: '+14155552671',
      whatsappNumber: '+919876543210',
      officeAddress: '1 Travel Street',
      instagramUrl: 'https://instagram.com/tramper',
      facebookUrl: '',
      youtubeUrl: '',
    })
    expect(supabaseMock.from).toHaveBeenCalledWith('site_settings')
    expect(select.mock.calls[0][0]).not.toContain('updated_by')
    expect(eq).toHaveBeenCalledWith('id', 1)
  })

  it('normalizes international numbers and persists blank optional fields as null', async () => {
    const row = {
      id: 1,
      company_name: 'TRAMPER India',
      contact_email: 'contact@tramper.in',
      contact_phone: '+14155552671',
      whatsapp_number: '+919876543210',
      office_address: '1 Travel Street',
      instagram_url: 'https://instagram.com/tramper',
      facebook_url: null,
      youtube_url: null,
    }
    const single = vi.fn().mockResolvedValue({ data: row, error: null })
    const select = vi.fn(() => ({ single }))
    const upsert = vi.fn(() => ({ select }))
    supabaseMock.from.mockReturnValue({ upsert })

    await expect(saveCompanySettings({
      ...validSettings,
      contactPhone: '+1 (415) 555-2671',
      whatsappNumber: '+91 98765-43210',
      officeAddress: ' 1 Travel Street ',
      facebookUrl: '',
      youtubeUrl: '',
    })).resolves.toMatchObject({ contactPhone: '+14155552671', whatsappNumber: '+919876543210' })

    expect(upsert).toHaveBeenCalledWith({
      id: 1,
      company_name: 'TRAMPER India',
      contact_email: 'contact@tramper.in',
      contact_phone: '+14155552671',
      whatsapp_number: '+919876543210',
      office_address: '1 Travel Street',
      instagram_url: 'https://instagram.com/tramper',
      facebook_url: null,
      youtube_url: null,
    }, { onConflict: 'id' })
  })

  it('rejects invalid email, local phone numbers and non-HTTPS social URLs before writing', async () => {
    await expect(saveCompanySettings({
      ...validSettings,
      contactEmail: 'not-an-email',
      contactPhone: '555-1234',
      instagramUrl: 'http://instagram.com/tramper',
    })).rejects.toMatchObject({
      fieldErrors: {
        contactEmail: expect.any(String),
        contactPhone: expect.any(String),
        instagramUrl: expect.any(String),
      },
    })
    expect(supabaseMock.from).not.toHaveBeenCalled()
    expect(isSafeHttpsUrl('https://instagram.com/tramper')).toBe(true)
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpsUrl('http://instagram.com/tramper')).toBe(false)
  })

  it('builds contact links only from valid international numbers and describes RLS failures', () => {
    expect(buildWhatsAppUrl('+919876543210')).toBe('https://wa.me/919876543210')
    expect(buildWhatsAppUrl('919876543210')).toBe('')
    expect(buildTelephoneHref('+14155552671')).toBe('tel:+14155552671')
    expect(buildTelephoneHref('4155552671')).toBe('')
    expect(companySettingsErrorMessage({ code: '42501' })).toContain('authorized administrator')
  })
})
