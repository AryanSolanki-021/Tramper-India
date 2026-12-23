import { useEffect } from 'react'

const widgetId = import.meta.env.VITE_FEATURABLE_WIDGET_ID?.trim()
const embedScriptUrl = 'https://cdn.featurable.com/widget/v2/embed.js'

export default function GoogleReviewsSection() {
  useEffect(() => {
    if (!widgetId) return undefined

    document.querySelectorAll('script[src]').forEach((script) => {
      if (script.getAttribute('src') === embedScriptUrl) script.remove()
    })

    const script = document.createElement('script')
    script.src = embedScriptUrl
    script.defer = true
    script.charset = 'UTF-8'
    document.body.appendChild(script)

    return () => script.remove()
  }, [])

  if (!widgetId) {
    return <p className="google-reviews-message" role="status">Traveller reviews are temporarily unavailable.</p>
  }

  return (
    <div className="google-reviews-feed">
      <div id={`featurable-${widgetId}`} data-featurable-async />
    </div>
  )
}
