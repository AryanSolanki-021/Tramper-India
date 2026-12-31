import { useEffect, useRef, useState } from 'react'

const widgetId = import.meta.env.VITE_FEATURABLE_WIDGET_ID?.trim()
const embedScriptUrl = 'https://cdn.featurable.com/widget/v2/embed.js'

export default function GoogleReviewsSection() {
  const containerRef = useRef(null)
  const [shouldLoad, setShouldLoad] = useState(
    () => typeof IntersectionObserver === 'undefined',
  )

  useEffect(() => {
    if (!widgetId || shouldLoad) return undefined
    const node = containerRef.current
    if (!node) return undefined

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoad(true)
          observer.disconnect()
        }
      },
      { rootMargin: '400px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [shouldLoad])

  useEffect(() => {
    if (!widgetId || !shouldLoad) return undefined

    document.querySelectorAll('script[src]').forEach((script) => {
      if (script.getAttribute('src') === embedScriptUrl) script.remove()
    })

    const script = document.createElement('script')
    script.src = embedScriptUrl
    script.defer = true
    script.charset = 'UTF-8'
    document.body.appendChild(script)

    return () => script.remove()
  }, [shouldLoad])

  if (!widgetId) {
    return <p className="google-reviews-message" role="status">Traveller reviews are temporarily unavailable.</p>
  }

  return (
    <div className="google-reviews-feed" ref={containerRef}>
      {shouldLoad && <div id={`featurable-${widgetId}`} data-featurable-async />}
    </div>
  )
}
