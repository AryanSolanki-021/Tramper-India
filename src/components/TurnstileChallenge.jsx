import { useEffect, useRef } from 'react'

const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

export default function TurnstileChallenge({ siteKey, resetVersion, onToken, onStatus }) {
  const containerRef = useRef(null)
  const widgetIdRef = useRef(null)
  const callbacksRef = useRef({ onToken, onStatus })

  useEffect(() => {
    callbacksRef.current = { onToken, onStatus }
  }, [onToken, onStatus])

  useEffect(() => {
    let active = true
    let script = document.querySelector('script[data-tramper-turnstile]')

    function renderWidget() {
      if (!active || !window.turnstile || !containerRef.current || widgetIdRef.current) return
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          action: 'customer_enquiry',
          callback: (token) => {
            callbacksRef.current.onToken(token)
            callbacksRef.current.onStatus('ready')
          },
          'expired-callback': () => {
            callbacksRef.current.onToken('')
            callbacksRef.current.onStatus('loading')
            if (widgetIdRef.current) window.turnstile.reset(widgetIdRef.current)
          },
          'error-callback': () => {
            callbacksRef.current.onToken('')
            callbacksRef.current.onStatus('unavailable')
          },
        })
        callbacksRef.current.onStatus('ready')
      } catch {
        callbacksRef.current.onStatus('unavailable')
      }
    }

    function handleLoad() {
      if (script) script.dataset.loaded = 'true'
      renderWidget()
    }
    function handleError() {
      callbacksRef.current.onStatus('unavailable')
    }

    if (window.turnstile) {
      renderWidget()
    } else {
      if (!script) {
        script = document.createElement('script')
        script.src = TURNSTILE_SCRIPT_URL
        script.async = true
        script.defer = true
        script.dataset.tramperTurnstile = 'true'
        document.head.appendChild(script)
      }
      script.addEventListener('load', handleLoad)
      script.addEventListener('error', handleError)
      if (script.dataset.loaded === 'true') renderWidget()
    }

    return () => {
      active = false
      script?.removeEventListener('load', handleLoad)
      script?.removeEventListener('error', handleError)
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current)
        widgetIdRef.current = null
      }
    }
  }, [siteKey])

  useEffect(() => {
    if (resetVersion > 0 && widgetIdRef.current && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current)
    }
  }, [resetVersion])

  return <div className="enquiry-turnstile" ref={containerRef} aria-label="Security verification" />
}
