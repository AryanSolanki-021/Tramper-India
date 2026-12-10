import { useContext } from 'react'
import { PublicCompanySettingsContext } from '../contexts/companySettingsContext'

export function usePublicCompanySettings() {
  return useContext(PublicCompanySettingsContext)
}
