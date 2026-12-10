import { useRef, useState } from 'react'
import EnquirySuccessModal from './EnquirySuccessModal'
import TurnstileChallenge from './TurnstileChallenge'
import {
  createIdempotencyKey,
  createEnquiryRequest,
  ENQUIRY_FIELD_LIMITS,
  EnquirySubmissionError,
  getEnquiryCalendarDate,
  submitEnquiry,
  validateEnquiry,
} from '../services/enquiryService'

const EMPTY_VALUES = {
  fullName: '',
  mobileNumber: '',
  email: '',
  interestedPackage: '',
  expectedTravelDate: '',
  numberOfTravellers: '',
  message: '',
}

const FIELD_LABELS = {
  fullName: 'Full Name',
  mobileNumber: 'Mobile / WhatsApp Number',
  email: 'Email Address',
  interestedPackage: 'Interested Package / Destination',
  expectedTravelDate: 'Expected Travel Date',
  numberOfTravellers: 'Number of Travellers',
  message: 'Additional Requirements / Message',
}

export default function EnquiryForm({
  packageSelection = null,
  packageStatus = '',
  source = 'contact_page',
  onAccepted,
}) {
  const submissionInFlightRef = useRef(false)
  const [values, setValues] = useState(EMPTY_VALUES)
  const [errors, setErrors] = useState({})
  const [touchedFields, setTouchedFields] = useState({})
  const [hasSubmitted, setHasSubmitted] = useState(false)
  const [submissionError, setSubmissionError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [successOpen, setSuccessOpen] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey)
  const [turnstileToken, setTurnstileToken] = useState('')
  const [turnstileStatus, setTurnstileStatus] = useState(import.meta.env.VITE_TURNSTILE_SITE_KEY ? 'loading' : 'unavailable')
  const [turnstileResetVersion, setTurnstileResetVersion] = useState(0)
  const minimumTravelDate = getEnquiryCalendarDate()
  const turnstileSiteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY || ''

  const displayedPackageInterest = touchedFields.interestedPackage
    ? values.interestedPackage
    : packageSelection?.name || values.interestedPackage
  const currentValues = { ...values, interestedPackage: displayedPackageInterest }

  function updateField(field, value) {
    const nextValues = { ...values, [field]: value }
    setValues(nextValues)
    setSubmissionError('')
    setIdempotencyKey(createIdempotencyKey())
    if (touchedFields[field] || hasSubmitted) {
      setErrors((current) => ({ ...current, [field]: validateEnquiry(nextValues)[field] || '' }))
    }
  }

  function markTouched(field) {
    if (field === 'interestedPackage') {
      setValues((current) => ({ ...current, interestedPackage: displayedPackageInterest }))
    }
    setTouchedFields((current) => ({ ...current, [field]: true }))
    setErrors((current) => ({ ...current, [field]: validateEnquiry(currentValues)[field] || '' }))
  }

  function fieldAttributes(field) {
    return {
      id: `enquiry-${field}`,
      name: field,
      'aria-invalid': Boolean(errors[field]),
      'aria-describedby': errors[field] ? `enquiry-${field}-error` : undefined,
      onBlur: () => markTouched(field),
    }
  }

  function fieldError(field) {
    return errors[field] ? <span className="enquiry-field-error" id={`enquiry-${field}-error`} role="alert">{errors[field]}</span> : null
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (submissionInFlightRef.current) return
    setHasSubmitted(true)
    const validationErrors = validateEnquiry(currentValues)
    setErrors(validationErrors)
    setSubmissionError('')
    if (Object.values(validationErrors).some(Boolean)) return

    if (source === 'package_detail' && packageStatus.startsWith('Checking')) {
      setSubmissionError('Please wait while we verify the selected published package.')
      return
    }
    if (turnstileStatus !== 'ready' || !turnstileToken) {
      setSubmissionError(turnstileSiteKey
        ? 'Complete the security check before submitting your enquiry.'
        : 'Security verification is not configured. Your enquiry was not sent or saved.')
      return
    }

    const requestSource = source === 'package_detail' && !packageSelection ? 'contact_page' : source
    const request = createEnquiryRequest(currentValues, packageSelection, requestSource)
    submissionInFlightRef.current = true
    setIsSubmitting(true)
    try {
      const response = await submitEnquiry(request, { idempotencyKey, turnstileToken })
      if (response?.accepted === true && response?.persisted === true) {
        setValues(EMPTY_VALUES)
        setErrors({})
        setTouchedFields({})
        setHasSubmitted(false)
        setIdempotencyKey(createIdempotencyKey())
        onAccepted?.()
        setSuccessOpen(true)
      } else {
        setSubmissionError('We could not confirm that your enquiry was safely recorded. Your information has been kept in the form.')
      }
    } catch (error) {
      setSubmissionError(error instanceof EnquirySubmissionError
        ? error.message
        : 'Your enquiry could not be confirmed. Your information has been kept in the form.')
    } finally {
      submissionInFlightRef.current = false
      setIsSubmitting(false)
      setTurnstileToken('')
      setTurnstileStatus('loading')
      setTurnstileResetVersion((current) => current + 1)
    }
  }

  function closeSuccessModal() {
    setSuccessOpen(false)
  }

  return (
    <>
      <section className="enquiry-form-card" aria-labelledby="enquiry-form-title">
        <div className="enquiry-form-heading">
          <span className="eyebrow">PLAN YOUR JOURNEY</span>
          <h2 id="enquiry-form-title">Tell us what you have in mind.</h2>
          <p>Share a few details and our team can help you explore the right journey.</p>
        </div>

        <p className="enquiry-development-notice">
          Website enquiries are intended to be stored securely in Supabase. Zoho CRM is not connected in this phase.
        </p>

        <form className="enquiry-form" onSubmit={handleSubmit} noValidate>
          <fieldset className="enquiry-fields-grid" disabled={isSubmitting} aria-label="Enquiry details">
            <label className="enquiry-field" htmlFor="enquiry-fullName">
              <span>{FIELD_LABELS.fullName} <span className="enquiry-required" aria-hidden="true">*</span></span>
              <input
                {...fieldAttributes('fullName')}
                type="text"
                autoComplete="name"
                maxLength={ENQUIRY_FIELD_LIMITS.fullName}
                required
                value={values.fullName}
                onChange={(event) => updateField('fullName', event.target.value)}
              />
              {fieldError('fullName')}
            </label>

            <label className="enquiry-field" htmlFor="enquiry-mobileNumber">
              <span>{FIELD_LABELS.mobileNumber} <span className="enquiry-required" aria-hidden="true">*</span></span>
              <input
                {...fieldAttributes('mobileNumber')}
                type="tel"
                autoComplete="tel"
                inputMode="tel"
                maxLength={ENQUIRY_FIELD_LIMITS.mobileNumber}
                placeholder="+91 98765 43210"
                required
                value={values.mobileNumber}
                onChange={(event) => updateField('mobileNumber', event.target.value)}
              />
              {fieldError('mobileNumber')}
            </label>

            <label className="enquiry-field" htmlFor="enquiry-email">
              <span>{FIELD_LABELS.email}</span>
              <input
                {...fieldAttributes('email')}
                type="email"
                autoComplete="email"
                maxLength={ENQUIRY_FIELD_LIMITS.email}
                value={values.email}
                onChange={(event) => updateField('email', event.target.value)}
              />
              {fieldError('email')}
            </label>

            <label className="enquiry-field" htmlFor="enquiry-interestedPackage">
              <span>{FIELD_LABELS.interestedPackage}</span>
              <input
                {...fieldAttributes('interestedPackage')}
                type="text"
                maxLength={ENQUIRY_FIELD_LIMITS.interestedPackage}
                value={displayedPackageInterest}
                onChange={(event) => {
                  setTouchedFields((current) => ({ ...current, interestedPackage: true }))
                  updateField('interestedPackage', event.target.value)
                }}
              />
              {fieldError('interestedPackage')}
              {packageStatus && <span className="enquiry-package-status" role="status">{packageStatus}</span>}
            </label>

            <label className="enquiry-field" htmlFor="enquiry-expectedTravelDate">
              <span>{FIELD_LABELS.expectedTravelDate}</span>
              <input
                {...fieldAttributes('expectedTravelDate')}
                type="date"
                min={minimumTravelDate}
                value={values.expectedTravelDate}
                onChange={(event) => updateField('expectedTravelDate', event.target.value)}
              />
              {fieldError('expectedTravelDate')}
            </label>

            <label className="enquiry-field" htmlFor="enquiry-numberOfTravellers">
              <span>{FIELD_LABELS.numberOfTravellers}</span>
              <input
                {...fieldAttributes('numberOfTravellers')}
                type="number"
                inputMode="numeric"
                min="1"
                step="1"
                value={values.numberOfTravellers}
                onChange={(event) => updateField('numberOfTravellers', event.target.value)}
              />
              {fieldError('numberOfTravellers')}
            </label>

            <label className="enquiry-field enquiry-message-field" htmlFor="enquiry-message">
              <span>{FIELD_LABELS.message}</span>
              <textarea
                {...fieldAttributes('message')}
                rows="4"
                maxLength={ENQUIRY_FIELD_LIMITS.message}
                value={values.message}
                onChange={(event) => updateField('message', event.target.value)}
              />
              <span className="enquiry-field-hint">{values.message.length}/{ENQUIRY_FIELD_LIMITS.message} characters</span>
              {fieldError('message')}
            </label>
          </fieldset>

          {turnstileSiteKey
            ? <div className="enquiry-security-check">
              <TurnstileChallenge
                siteKey={turnstileSiteKey}
                resetVersion={turnstileResetVersion}
                onToken={setTurnstileToken}
                onStatus={setTurnstileStatus}
              />
              {turnstileStatus === 'loading' && <span role="status">Loading security verification…</span>}
              {turnstileStatus === 'unavailable' && <span role="alert">Security verification is temporarily unavailable. Please try again later.</span>}
            </div>
            : <p className="enquiry-security-unavailable" role="status">
              Security verification is not configured. Enquiry submission is unavailable.
            </p>}

          <p className="enquiry-privacy-notice">
            By submitting this form, you agree to be contacted by TRAMPER India regarding your travel enquiry.
            <span>Privacy Policy content is a launch requirement.</span>
          </p>

          {submissionError && <p className="enquiry-submission-error" role="alert">{submissionError}</p>}

          <button className="button enquiry-submit-button" type="submit" disabled={isSubmitting}>
            {isSubmitting ? 'Submitting enquiry…' : 'Submit enquiry'}
          </button>
        </form>
      </section>

      <EnquirySuccessModal isOpen={successOpen} onClose={closeSuccessModal} />
    </>
  )
}
