import { describe, expect, it } from 'vitest'
import {
  buildMonthGrid,
  findJumpDepartureMonth,
  getDepartureMonthSummaries,
  getInitialCalendarState,
  getNavigationBounds,
  toMonthKey,
} from './departureCalendarUtils'

describe('departureCalendarUtils', () => {
  const sampleBatches = [
    { id: 'b1', departure_date: '2027-03-10', return_date: '2027-03-18', price_override: 20999 },
    { id: 'b2', departure_date: '2027-03-24', return_date: '2027-04-01', price_override: 21999 },
    { id: 'b3', departure_date: '2027-05-12', return_date: '2027-05-20', price_override: null },
    { id: 'b4', departure_date: '2027-08-05', return_date: '2027-08-13', price_override: 22999 },
    { id: 'b5', departure_date: '2027-11-18', return_date: '2027-11-26', price_override: 23999 },
    { id: 'b6', departure_date: '2028-01-14', return_date: '2028-01-22', price_override: 24999 },
  ]

  it('opens on the earliest upcoming departure month and pre-selects that batch', () => {
    const state = getInitialCalendarState(sampleBatches, '2027-01-05')
    expect(state.initialMonth).toEqual({ year: 2027, month: 2 })
    expect(state.initialBatchId).toBe('b1')
  })

  it('skips past batches and falls back to current month when none are in the future', () => {
    const upcomingOnly = getInitialCalendarState(sampleBatches, '2027-04-02')
    expect(upcomingOnly.initialMonth).toEqual({ year: 2027, month: 4 })
    expect(upcomingOnly.initialBatchId).toBe('b3')

    const allPast = getInitialCalendarState(sampleBatches, '2029-01-01')
    expect(allPast.initialMonth).toEqual({ year: 2029, month: 0 })
    expect(allPast.initialBatchId).toBeNull()
  })

  it('always builds a fixed 42-cell calendar grid regardless of month length', () => {
    const febGrid = buildMonthGrid({ year: 2026, month: 1 })
    const augGrid = buildMonthGrid({ year: 2027, month: 7 })
    expect(febGrid).toHaveLength(42)
    expect(augGrid).toHaveLength(42)
    expect(febGrid.filter((cell) => cell.inCurrentMonth)).toHaveLength(28)
    expect(augGrid.filter((cell) => cell.inCurrentMonth)).toHaveLength(31)
    expect(febGrid[0].iso).toBe('2026-02-01')
    expect(febGrid[0].weekday).toBe(0)
  })

  it('spans at least 12 months and expands to cover distant batches', () => {
    const bounds = getNavigationBounds(sampleBatches, '2027-01-05')
    expect(bounds.minMonth).toEqual({ year: 2027, month: 0 })
    expect(bounds.maxMonth).toEqual({ year: 2028, month: 0 })

    const emptyBounds = getNavigationBounds([], '2027-01-05')
    expect(emptyBounds.minMonth).toEqual({ year: 2027, month: 0 })
    expect(emptyBounds.maxMonth).toEqual({ year: 2027, month: 11 })
  })

  it('groups departure months and finds the next or previous jump month accurately', () => {
    const summaries = getDepartureMonthSummaries(sampleBatches)
    expect(summaries.map((item) => item.key)).toEqual([
      '2027-03',
      '2027-05',
      '2027-08',
      '2027-11',
      '2028-01',
    ])
    expect(summaries[0].count).toBe(2)
    expect(toMonthKey(2027, 2)).toBe('2027-03')

    const nextFromApril = findJumpDepartureMonth(summaries, { year: 2027, month: 3 })
    expect(nextFromApril?.key).toBe('2027-05')
    expect(nextFromApril?.direction).toBe('next')

    const prevFromFeb2028 = findJumpDepartureMonth(summaries, { year: 2028, month: 1 })
    expect(prevFromFeb2028?.key).toBe('2028-01')
    expect(prevFromFeb2028?.direction).toBe('prev')
  })
})
