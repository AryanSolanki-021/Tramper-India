import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getTurnstileSize } from '../services/turnstile'

const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

export default function TurnstileChallenge({ siteKey, resetVersion, retryVersion, onToken, onStatus }) {
  const containerRef = useRef(null)
  const widgetIdRef = useRef(null)
  const generationRef = useRef(0)
  const restoreFocusRef = useRef(false)
  const previousResetVersionRef = useRef(resetVersion)
  const sizeRef = useRef(null)
  const [size, setSize] = useState(null)
  const callbacksRef = useRef({ onToken, onStatus })

  useEffect(() => {
    callbacksRef.current = { onToken, onStatus }
  }, [onToken, onStatus])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return undefined

    function updateSize() {
      const width = container.getBoundingClientRect().width
      if (width <= 0) return
      const nextSize = getTurnstileSize(width)
      if (sizeRef.current === nextSize) return
      if (sizeRef.current) {
        restoreFocusRef.current = container.contains(document.activeElement)
        callbacksRef.current.onToken('')
        callbacksRef.current.onStatus('loading')
      }
      sizeRef.current = nextSize
      setSize(nextSize)
    }

    updateSize()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateSize)
      return () => window.removeEventListener('resize', updateSize)
    }

    const observer = new ResizeObserver(updateSize)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!size) return undefined
    let active = true
    const generation = ++generationRef.current
    let script = document.querySelector('script[data-tramper-turnstile]')

    function renderWidget() {
      if (!active || !window.turnstile || !containerRef.current || widgetIdRef.current) return
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          action: 'customer_enquiry',
          size,
          callback: (token) => {
            if (!active || generation !== generationRef.current) return
            callbacksRef.current.onToken(token)
            callbacksRef.current.onStatus('ready')
          },
          'expired-callback': () => {
            if (!active || generation !== generationRef.current) return
            callbacksRef.current.onToken('')
            callbacksRef.current.onStatus('expired')
            if (widgetIdRef.current) window.turnstile.reset(widgetIdRef.current)
          },
          'error-callback': () => {
            if (!active || generation !== generationRef.current) return
            callbacksRef.current.onToken('')
            callbacksRef.current.onStatus('unavailable')
          },
        })
        callbacksRef.current.onStatus('challenge')
        if (restoreFocusRef.current) {
          requestAnimationFrame(() => {
            if (!active || generation !== generationRef.current) return
            containerRef.current?.querySelector('iframe')?.focus()
            restoreFocusRef.current = false
          })
        }
      } catch {
        if (active && generation === generationRef.current) {
          callbacksRef.current.onToken('')
          callbacksRef.current.onStatus('unavailable')
        }
      }
    }

    function handleLoad() {
      if (script) {
        script.dataset.loaded = 'true'
        delete script.dataset.error
      }
      renderWidget()
    }
    function handleError() {
      if (!active || generation !== generationRef.current) return
      if (script) script.dataset.error = 'true'
      callbacksRef.current.onToken('')
      callbacksRef.current.onStatus('unavailable')
    }

    if (window.turnstile) {
      renderWidget()
    } else {
      if (script?.dataset.error === 'true') {
        script.remove()
        script = null
      }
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
      generationRef.current += 1
      script?.removeEventListener('load', handleLoad)
      script?.removeEventListener('error', handleError)
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current)
        widgetIdRef.current = null
      }
    }
  }, [siteKey, size, retryVersion])

  useEffect(() => {
    if (previousResetVersionRef.current === resetVersion) return
    previousResetVersionRef.current = resetVersion
    if (!widgetIdRef.current || !window.turnstile) return
    window.turnstile.reset(widgetIdRef.current)
    callbacksRef.current.onStatus('challenge')
  }, [resetVersion])

  return <div className="enquiry-turnstile" ref={containerRef} role="group" aria-label="Cloudflare security verification" />
}
