import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import type {
  ZohoAutomaticSyncStore,
  ZohoEnquiry,
  ZohoSyncStore,
  ZohoTokenCacheStore,
} from './zohoSync.ts'

const DATABASE_TIMEOUT_MS = 8_000

export class SupabaseZohoSyncStore implements ZohoAutomaticSyncStore, ZohoTokenCacheStore {
  constructor(private readonly client: SupabaseClient) {}

  async getPendingEnquiries(ids: string[]) {
    const { data, error } = await this.client
      .from('customer_enquiries')
      .select('id, full_name, mobile_number, email, interested_package, expected_travel_date, number_of_travellers, message, enquiry_source, created_at, crm_attempt_count, selected_batch_id, departure_type_snapshot, departure_date_snapshot, return_date_snapshot, effective_price_snapshot, price_basis_snapshot, package_name_snapshot')
      .in('id', ids)
      .eq('crm_status', 'pending')
      .eq('crm_sync_state', 'not_started')
      .is('zoho_lead_id', null)
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry lookup failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async claimPending(input: {
    claimToken: string
    enquiryIds: string[] | null
    createdAfter: string | null
    limit: number
  }) {
    const { data, error } = await this.client.rpc('claim_customer_enquiries_for_zoho', {
      p_claim_token: input.claimToken,
      p_enquiry_ids: input.enquiryIds,
      p_created_after: input.createdAfter,
      p_limit: input.limit,
      p_lease_seconds: 300,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry claim failed.')
    return (data ?? []) as ZohoEnquiry[]
  }

  async markCreationStarted(input: { enquiryId: string; claimToken: string }) {
    const { data, error } = await this.client.rpc('start_customer_enquiry_zoho_create', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry create start failed.')
    return data === true
  }

  async markSynced(input: { enquiryId: string; claimToken: string; zohoLeadId: string }) {
    const { data, error } = await this.client.rpc('complete_customer_enquiry_zoho', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
      p_zoho_lead_id: input.zohoLeadId,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry completion failed.')
    return data === true
  }

  async markFailed(input: {
    enquiryId: string
    claimToken: string
    errorCode: Parameters<ZohoSyncStore['markFailed']>[0]['errorCode']
    permanent: boolean
    nextAttemptAt: string | null
  }) {
    const { data, error } = await this.client.rpc('fail_customer_enquiry_zoho', {
      p_enquiry_id: input.enquiryId,
      p_claim_token: input.claimToken,
      p_error_code: input.errorCode,
      p_permanent: input.permanent,
      p_next_attempt_at: input.nextAttemptAt,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Enquiry failure update failed.')
    return data === true
  }

  async getAutomaticSyncBoundary() {
    const { data, error } = await this.client.rpc('get_customer_enquiry_zoho_auto_sync_boundary')
      .abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Automatic sync configuration lookup failed.')
    if (data === null) return null
    if (typeof data !== 'string' || !Number.isFinite(Date.parse(data))) {
      throw new Error('Automatic sync configuration is invalid.')
    }
    return data
  }

  async getOrClaimZohoTokenRefresh(claimToken: string) {
    const { data, error } = await this.client.rpc('acquire_customer_enquiry_zoho_token_refresh', {
      p_claim_token: claimToken,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error || !data || typeof data !== 'object') {
      throw new Error('Zoho token cache lookup failed.')
    }
    const result = data as Record<string, unknown>
    if (result.state === 'acquired') return { state: 'acquired' as const }
    if (result.state === 'waiting') return { state: 'waiting' as const }
    if (result.state === 'cached'
      && typeof result.encryptedToken === 'string'
      && typeof result.expiresAt === 'string') {
      return {
        state: 'cached' as const,
        encryptedToken: result.encryptedToken,
        expiresAt: result.expiresAt,
      }
    }
    throw new Error('Zoho token cache response is invalid.')
  }

  async saveZohoAccessToken(input: {
    claimToken: string
    encryptedToken: string
    expiresAt: string
  }) {
    const { data, error } = await this.client.rpc('save_customer_enquiry_zoho_access_token', {
      p_claim_token: input.claimToken,
      p_encrypted_access_token: input.encryptedToken,
      p_expires_at: input.expiresAt,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Zoho token cache save failed.')
    return data === true
  }

  async releaseZohoTokenRefresh(claimToken: string) {
    const { error } = await this.client.rpc('release_customer_enquiry_zoho_token_refresh', {
      p_claim_token: claimToken,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Zoho token refresh lease release failed.')
  }

  async invalidateZohoAccessToken(encryptedToken: string) {
    const { error } = await this.client.rpc('invalidate_customer_enquiry_zoho_access_token', {
      p_encrypted_access_token: encryptedToken,
    }).abortSignal(AbortSignal.timeout(DATABASE_TIMEOUT_MS))
    if (error) throw new Error('Zoho token cache invalidation failed.')
  }
}
