export const DEPARTURE_TIME_ZONE = 'Asia/Kolkata'

export function getDepartureCalendarDate(now = new Date(), timeZone = DEPARTURE_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type) => parts.find((value) => value.type === type)?.value
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (!year || !month || !day) throw new RangeError('Unable to calculate the departure calendar date.')
  return `${year}-${month}-${day}`
}

export function sortDepartureBatches(batches = []) {
  return [...batches].sort((left, right) => left.departure_date.localeCompare(right.departure_date))
}

export function getUpcomingDepartureBatches(batches = [], today = getDepartureCalendarDate()) {
  return sortDepartureBatches(batches.filter((batch) => (
    typeof batch.departure_date === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(batch.departure_date)
    && batch.departure_date >= today
    && typeof batch.return_date === 'string'
    && batch.return_date >= batch.departure_date
  )))
}

export function getEffectiveDeparturePrice(batch, packagePrice) {
  const price = batch?.price_override ?? packagePrice
  return price === null || price === undefined || price === '' ? null : Number(price)
}

export function formatDeparturePrice(price) {
  if (price === null || price === undefined || (typeof price === 'string' && !price.trim())) {
    return 'Price on request'
  }
  const amount = Number(price)
  if (!Number.isFinite(amount)) return 'Price on request'
  return `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

export function formatDepartureDate(date) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return ''
  const parsed = new Date(`${date}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return ''
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed)
}

export function validateDepartureBatches(batches, {
  today = getDepartureCalendarDate(),
  allowIncomplete = false,
  requireUpcoming = false,
  packagePrice = null,
} = {}) {
  const errors = []
  const seenDates = new Set()
  const upcoming = []

  if (!Array.isArray(batches)) return ['Departure batches must be a list.']

  for (const [index, batch] of batches.entries()) {
    const label = `Batch ${index + 1}`
    const departureDate = batch.departure_date || ''
    const returnDate = batch.return_date || ''
    const priceOverride = batch.price_override

    if ((!departureDate || !returnDate) && allowIncomplete) continue
    if (!isValidCalendarDate(departureDate)) {
      errors.push(`${label}: enter a valid departure date.`)
    }
    if (!isValidCalendarDate(returnDate)) {
      errors.push(`${label}: enter a valid return date.`)
    }
    if (isValidCalendarDate(departureDate) && isValidCalendarDate(returnDate) && returnDate < departureDate) {
      errors.push(`${label}: return date must be on or after departure date.`)
    }
    if (departureDate && seenDates.has(departureDate)) {
      errors.push('Departure dates must be unique within a package.')
    }
    if (departureDate) seenDates.add(departureDate)
    if (priceOverride !== '' && priceOverride !== null && priceOverride !== undefined) {
      const price = Number(priceOverride)
      if (!Number.isFinite(price) || price < 0) errors.push(`${label}: enter a non-negative price override.`)
    }
    if (isValidCalendarDate(departureDate)
      && isValidCalendarDate(returnDate)
      && returnDate >= departureDate
      && departureDate >= today) {
      upcoming.push(batch)
    }
  }

  if (requireUpcoming && upcoming.length === 0) {
    errors.push('Add at least one upcoming departure before publishing this fixed-departure package.')
  }
  if (upcoming.some((batch) => getEffectiveDeparturePrice(batch, packagePrice) === null)) {
    errors.push('Set a package price or a price override for every upcoming departure.')
  }
  return errors
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
