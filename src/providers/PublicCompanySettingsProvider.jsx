import { useEffect, useState } from 'react'
import {
  DEFAULT_COMPANY_SETTINGS,
  companySettingsErrorMessage,
  fetchCompanySettings,
} from '../services/companySettingsService'
import { PublicCompanySettingsContext } from '../contexts/companySettingsContext'

export function PublicCompanySettingsProvider({ children }) {
  const [state, setState] = useState({
    settings: DEFAULT_COMPANY_SETTINGS,
    loading: true,
    error: '',
  })

  useEffect(() => {
    let active = true
    fetchCompanySettings()
      .then((settings) => {
        if (active) setState({ settings, loading: false, error: '' })
      })
      .catch((error) => {
        console.error('Unable to load public company settings.', error)
        if (active) {
          setState({
            settings: DEFAULT_COMPANY_SETTINGS,
            loading: false,
            error: companySettingsErrorMessage(error),
          })
        }
      })
    return () => { active = false }
  }, [])

  return (
    <PublicCompanySettingsContext.Provider value={state}>
      {children}
    </PublicCompanySettingsContext.Provider>
  )
}
