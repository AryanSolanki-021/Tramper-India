import { describe, expect, it } from 'vitest'
import {
  formatDepartureDate,
  formatDeparturePrice,
  getDepartureCalendarDate,
  getEffectiveDeparturePrice,
  getUpcomingDepartureBatches,
  validateDepartureBatches,
} from './packageDepartures'

describe('package departure helpers', () => {
  it('uses the Asia/Kolkata date and includes departures happening today', () => {
    const afterMidnightInIndia = new Date('2027-05-09T19:00:00.000Z')
    expect(getDepartureCalendarDate(afterMidnightInIndia)).toBe('2027-05-10')
    expect(getUpcomingDepartureBatches([
      { departure_date: '2027-05-09', return_date: '2027-05-10' },
      { departure_date: '2027-05-10', return_date: '2027-05-11' },
      { departure_date: '2027-05-12', return_date: '2027-05-13' },
    ], '2027-05-10').map((batch) => batch.departure_date)).toEqual(['2027-05-10', '2027-05-12'])
  })

  it('uses batch overrides and package fallback prices with Indian formatting', () => {
    expect(getEffectiveDeparturePrice({ price_override: 24999 }, 20000)).toBe(24999)
    expect(getEffectiveDeparturePrice({ price_override: null }, 20000)).toBe(20000)
    expect(getEffectiveDeparturePrice({ price_override: '' }, null)).toBeNull()
    expect(getEffectiveDeparturePrice({ price_override: 0 }, 20000)).toBe(0)
    expect(formatDeparturePrice(24999)).toBe('₹24,999')
    expect(formatDeparturePrice(0)).toBe('₹0')
    expect(formatDeparturePrice(null)).toBe('Price on request')
    expect(formatDeparturePrice('')).toBe('Price on request')
    expect(formatDeparturePrice('   ')).toBe('Price on request')
    expect(formatDepartureDate('2027-05-10')).toBe('10 May 2027')
  })

  it('rejects duplicate departures, invalid return dates, and invalid prices', () => {
    const errors = validateDepartureBatches([
      { departure_date: '2027-05-10', return_date: '2027-05-09', price_override: -1 },
      { departure_date: '2027-05-10', return_date: '2027-05-12', price_override: '' },
    ], { today: '2027-05-01', packagePrice: 20000 })

    expect(errors).toContain('Departure dates must be unique within a package.')
    expect(errors).toContain('Batch 1: return date must be on or after departure date.')
    expect(errors).toContain('Batch 1: enter a non-negative price override.')
  })

  it('allows empty drafts but requires an upcoming priced batch for publication', () => {
    expect(validateDepartureBatches([], { today: '2027-05-01', allowIncomplete: true })).toEqual([])
    expect(validateDepartureBatches([], { today: '2027-05-01', requireUpcoming: true }))
      .toContain('Add at least one upcoming departure before publishing this fixed-departure package.')
    expect(validateDepartureBatches([
      { departure_date: '2027-05-01', return_date: '2027-05-02', price_override: null },
    ], { today: '2027-05-01', requireUpcoming: true, packagePrice: null }))
      .toContain('Set a package price or a price override for every upcoming departure.')
  })
})
