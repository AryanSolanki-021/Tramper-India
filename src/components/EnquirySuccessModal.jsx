import { useEffect, useRef } from 'react'
import { CheckCircle2 } from 'lucide-react'

export default function EnquirySuccessModal({ isOpen, onClose }) {
  const doneButtonRef = useRef(null)

  useEffect(() => {
    if (!isOpen) return undefined

    const previousFocus = document.activeElement
    doneButtonRef.current?.focus()

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.key === 'Tab') {
        event.preventDefault()
        doneButtonRef.current?.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [isOpen, onClose])

  if (!isOpen) return null

  return (
    <div className="enquiry-modal-backdrop">
      <section
        className="enquiry-success-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="enquiry-success-title"
        aria-describedby="enquiry-success-message"
      >
        <div className="enquiry-success-brand">TRAMPER <span>INDIA</span></div>
        <CheckCircle2 className="enquiry-success-icon" size={54} aria-hidden="true" />
        <h2 id="enquiry-success-title">Thank You for Your Enquiry!</h2>
        <p id="enquiry-success-message">We've received your enquiry successfully. Our TRAMPER India team will get in touch with you soon to help plan your journey.</p>
        <button ref={doneButtonRef} className="button enquiry-success-done" type="button" onClick={onClose}>Done</button>
      </section>
    </div>
  )
}
