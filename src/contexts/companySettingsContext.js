import { createContext } from 'react'
import { DEFAULT_COMPANY_SETTINGS } from '../services/companySettingsService'

export const PublicCompanySettingsContext = createContext({
  settings: DEFAULT_COMPANY_SETTINGS,
  loading: true,
  error: '',
})
