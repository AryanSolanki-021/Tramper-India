import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import DepartureCalendar from './DepartureCalendar'

describe('DepartureCalendar rendering', () => {
  const batches = [
    { id: 'b1', departure_date: '2027-03-10', return_date: '2027-03-18', price_override: 20999 },
    { id: 'b2', departure_date: '2027-05-12', return_date: '2027-05-20', price_override: null },
  ]

  it('pre-selects the earliest upcoming batch with formatted dates, duration, price, and enquiry link', () => {
    const markup = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DepartureCalendar, {
          batches,
          packagePrice: 19500,
          priceBasis: 'Per person',
          durationDays: 9,
          durationNights: 8,
          today: '2027-01-15',
          enquiryState: { source: 'package_detail', packageId: 'p1', packageSlug: 'spiti' },
        }),
      ),
    )

    expect(markup).toContain('March 2027')
    expect(markup).toContain('10 Mar 2027 – 18 Mar 2027')
    expect(markup).toContain('9 days / 8 nights')
    expect(markup).toContain('₹20,999')
    expect(markup).toContain('Per person')
    expect(markup).toContain('href="/contact"')
    expect(markup).toContain('Enquire Now')
    expect(markup).toContain('departure-month-chip')
    expect(markup).toContain('aria-pressed="true"')
    expect(markup).toContain('Upcoming batches')
    const batchPickerMarkup = markup.split('<ul class="departure-batch-list">')[1].split('</ul>')[0]
    expect(batchPickerMarkup.indexOf('10 Mar 2027')).toBeLessThan(batchPickerMarkup.indexOf('12 May 2027'))
    expect(batchPickerMarkup).toContain('class="departure-batch-option is-selected"')
  })

  it('renders the stable empty-month message when no future departures exist', () => {
    const markup = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DepartureCalendar, {
          batches: [],
          packagePrice: 19500,
          priceBasis: 'Per person',
          durationDays: 9,
          durationNights: 8,
          today: '2027-01-15',
        }),
      ),
    )

    expect(markup).toContain('January 2027')
    expect(markup).toContain('No departures this month')
  })
})
