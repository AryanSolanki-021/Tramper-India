import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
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
import {
  formatDepartureDate,
  formatDeparturePrice,
  getEffectiveDeparturePrice,
  getUpcomingDepartureBatches,
} from '../services/packageDepartures'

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
  const turnstileRetryButtonRef = useRef(null)
  const restoreTurnstileFocusRef = useRef(false)
  const [values, setValues] = useState(EMPTY_VALUES)
  const [errors, setErrors] = useState({})
  const [touchedFields, setTouchedFields] = useState({})
  const [hasSubmitted, setHasSubmitted] = useState(false)
  const [submissionError, setSubmissionError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [successOpen, setSuccessOpen] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey)
  const [selectedBatchId, setSelectedBatchId] = useState(packageSelection?.requestedBatchId || '')
  const [availableBatches, setAvailableBatches] = useState(packageSelection?.batches || [])
  const [turnstileToken, setTurnstileToken] = useState('')
  const [turnstileStatus, setTurnstileStatus] = useState(import.meta.env.VITE_TURNSTILE_SITE_KEY ? 'loading' : 'unavailable')
  const [turnstileResetVersion, setTurnstileResetVersion] = useState(0)
  const [turnstileRetryVersion, setTurnstileRetryVersion] = useState(0)
  const minimumTravelDate = getEnquiryCalendarDate()
  const turnstileSiteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY || ''
  const isFixedDeparture = packageSelection?.departureType === 'fixed'
  const upcomingBatches = isFixedDeparture
    ? getUpcomingDepartureBatches(availableBatches)
    : []
  const selectedBatch = upcomingBatches.find((batch) => batch.id === selectedBatchId) || null

  useEffect(() => {
    setSelectedBatchId(packageSelection?.requestedBatchId || '')
    setAvailableBatches(packageSelection?.batches || [])
  }, [packageSelection?.id, packageSelection?.requestedBatchId, packageSelection?.batches])

  useEffect(() => {
    if (!restoreTurnstileFocusRef.current) return
    if (turnstileStatus === 'challenge') {
      document.querySelector('.enquiry-turnstile iframe')?.focus()
    } else if (turnstileStatus === 'unavailable') {
      turnstileRetryButtonRef.current?.focus()
    } else {
      return
    }
    restoreTurnstileFocusRef.current = false
  }, [turnstileStatus, turnstileRetryVersion])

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
    if (isFixedDeparture && selectedBatchId === '__needs_reselection__') {
      setSubmissionError('Review the updated departure dates and price, then select the batch again.')
      return
    }
    if (isFixedDeparture && selectedBatchId && !selectedBatch) {
      setSubmissionError('That departure is no longer available. Select a current departure or choose a general enquiry.')
      return
    }
    if (turnstileStatus !== 'ready' || !turnstileToken) {
      setSubmissionError(turnstileSiteKey
        ? 'Complete the security check before submitting your enquiry.'
        : 'Security verification is not configured. Your enquiry was not sent or saved.')
      return
    }

    const requestSource = source === 'package_detail' && !packageSelection ? 'contact_page' : source
    const batchSelection = selectedBatch ? {
      ...selectedBatch,
      effective_price: getEffectiveDeparturePrice(selectedBatch, packageSelection.price),
      price_basis: selectedBatch.price_basis || packageSelection.priceBasis,
      package_name: selectedBatch.package_name || packageSelection.name,
    } : null
    const request = createEnquiryRequest(currentValues, packageSelection, requestSource, batchSelection)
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
        setSelectedBatchId('')
        onAccepted?.()
        setSuccessOpen(true)
      } else {
        setSubmissionError('We could not confirm that your enquiry was safely recorded. Your information has been kept in the form.')
      }
    } catch (error) {
      if (error instanceof EnquirySubmissionError && error.status === 409 && isFixedDeparture) {
        if (error.batch) {
          setAvailableBatches((current) => [
            ...current.filter((batch) => batch.id !== error.batch.id),
            {
              id: error.batch.id,
              departure_date: error.batch.departureDate,
              return_date: error.batch.returnDate,
              price_override: error.batch.effectivePrice,
              price_basis: error.batch.priceBasis,
              package_name: error.batch.packageName,
            },
          ])
        }
        setSelectedBatchId('__needs_reselection__')
      }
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

  function retryTurnstile() {
    restoreTurnstileFocusRef.current = document.activeElement === turnstileRetryButtonRef.current
    setTurnstileToken('')
    setTurnstileStatus('loading')
    setTurnstileRetryVersion((current) => current + 1)
  }

  return (
    <>
      <section className="enquiry-form-card" aria-labelledby="enquiry-form-title">
        <div className="enquiry-form-heading">
          <span className="eyebrow">PLAN YOUR JOURNEY</span>
          <h2 id="enquiry-form-title">Tell us what you have in mind.</h2>
          <p>Share a few details and our team can help you explore the right journey.</p>
        </div>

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

            {isFixedDeparture
              ? <label className="enquiry-field" htmlFor="enquiry-selectedBatch">
                <span>Upcoming departure</span>
                <select
                  id="enquiry-selectedBatch"
                  name="selectedBatch"
                  value={selectedBatchId}
                  onChange={(event) => {
                    setSelectedBatchId(event.target.value)
                    setSubmissionError('')
                    setIdempotencyKey(createIdempotencyKey())
                  }}
                >
                  <option value="">General enquiry (no specific departure)</option>
                  {selectedBatchId === '__needs_reselection__' && <option value="__needs_reselection__" disabled>Review changed departure details</option>}
                  {upcomingBatches.map((batch) => {
                    const price = getEffectiveDeparturePrice(batch, packageSelection.price)
                    return <option key={batch.id} value={batch.id}>
                      {formatDepartureDate(batch.departure_date)} – {formatDepartureDate(batch.return_date)} · {formatDeparturePrice(price)}
                    </option>
                  })}
                </select>
                {selectedBatch
                  ? <span className="enquiry-package-status" role="status">
                    Price basis: {packageSelection.priceBasis || 'Per person'}
                  </span>
                  : <span className="enquiry-package-status">{upcomingBatches.length ? 'Choose a scheduled departure or continue with a general enquiry.' : 'No upcoming departures are listed. Contact us for the next schedule.'}</span>}
              </label>
              : <label className="enquiry-field" htmlFor="enquiry-expectedTravelDate">
                <span>{FIELD_LABELS.expectedTravelDate}</span>
                <input
                  {...fieldAttributes('expectedTravelDate')}
                  type="date"
                  min={minimumTravelDate}
                  value={values.expectedTravelDate}
                  onChange={(event) => updateField('expectedTravelDate', event.target.value)}
                />
                {fieldError('expectedTravelDate')}
              </label>}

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
                retryVersion={turnstileRetryVersion}
                onToken={setTurnstileToken}
                onStatus={setTurnstileStatus}
              />
              {turnstileStatus === 'loading' && <span role="status">Loading security verification…</span>}
              {turnstileStatus === 'challenge' && <span role="status">Complete the security check to submit your enquiry.</span>}
              {turnstileStatus === 'expired' && <div className="enquiry-turnstile-message" role="alert">
                <span>Your security check expired. Complete it again before submitting.</span>
                <button ref={turnstileRetryButtonRef} className="enquiry-turnstile-retry" type="button" onClick={retryTurnstile}>Retry security check</button>
              </div>}
              {turnstileStatus === 'unavailable' && <div className="enquiry-turnstile-message" role="alert">
                <span>Security verification is temporarily unavailable.</span>
                <button ref={turnstileRetryButtonRef} className="enquiry-turnstile-retry" type="button" onClick={retryTurnstile}>Retry security check</button>
              </div>}
            </div>
            : <p className="enquiry-security-unavailable" role="status">
              Security verification is not configured. Enquiry submission is unavailable.
            </p>}

          <p className="enquiry-privacy-notice">
            By submitting this form, you agree to be contacted by TRAMPER India regarding your travel enquiry.
            <span><Link to="/privacy">Read the enquiry privacy notice (local review draft).</Link></span>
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
