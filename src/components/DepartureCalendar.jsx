import { useMemo, useState } from 'react'
import { ArrowRight, CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import {
  formatDepartureDate,
  formatDeparturePrice,
  getDepartureCalendarDate,
  getEffectiveDeparturePrice,
} from '../services/packageDepartures'
import {
  WEEKDAY_LABELS,
  addMonths,
  buildMonthGrid,
  compareMonths,
  findJumpDepartureMonth,
  formatMonthChip,
  formatMonthYear,
  getDepartureMonthSummaries,
  getInitialCalendarState,
  getMonthKeyFromDate,
  getNavigationBounds,
  normalizeBatches,
  toMonthKey,
} from './departureCalendarUtils'

function getBatchKey(batch) {
  return batch?.id ?? batch?.departure_date
}

export default function DepartureCalendar({
  batches = [],
  packagePrice = null,
  priceBasis = '',
  durationDays = null,
  durationNights = null,
  enquiryState = {},
  today = getDepartureCalendarDate(),
}) {
  const sortedBatches = useMemo(() => normalizeBatches(batches), [batches])
  const departureMonths = useMemo(() => getDepartureMonthSummaries(sortedBatches), [sortedBatches])
  const { minMonth, maxMonth } = useMemo(
    () => getNavigationBounds(sortedBatches, today),
    [sortedBatches, today],
  )
  const initialState = useMemo(
    () => getInitialCalendarState(sortedBatches, today),
    [sortedBatches, today],
  )

  const [viewedMonth, setViewedMonth] = useState(initialState.initialMonth)
  const [selectedBatchKey, setSelectedBatchKey] = useState(initialState.initialBatchId)

  const batchesByStartDate = useMemo(() => {
    const map = new Map()
    for (const batch of sortedBatches) {
      map.set(batch.departure_date, batch)
    }
    return map
  }, [sortedBatches])

  const viewedMonthKey = toMonthKey(viewedMonth.year, viewedMonth.month)
  const viewedMonthBatches = useMemo(
    () => sortedBatches.filter((batch) => getMonthKeyFromDate(batch.departure_date) === viewedMonthKey),
    [sortedBatches, viewedMonthKey],
  )

  const activeBatch = useMemo(() => {
    if (!viewedMonthBatches.length) return null
    return viewedMonthBatches.find((batch) => getBatchKey(batch) === selectedBatchKey)
      || viewedMonthBatches[0]
  }, [viewedMonthBatches, selectedBatchKey])

  const activeBatchSpanSource = activeBatch
    || sortedBatches.find((batch) => getBatchKey(batch) === selectedBatchKey)
    || null

  const gridCells = useMemo(() => buildMonthGrid(viewedMonth), [viewedMonth])
  const canGoPrev = compareMonths(viewedMonth, minMonth) > 0
  const canGoNext = compareMonths(viewedMonth, maxMonth) < 0
  const jumpTarget = useMemo(
    () => findJumpDepartureMonth(departureMonths, viewedMonth),
    [departureMonths, viewedMonth],
  )
  const spansMultipleYears = useMemo(() => {
    const years = new Set(departureMonths.map((entry) => entry.year))
    return years.size > 1
  }, [departureMonths])

  function navigateToMonth(nextMonth) {
    setViewedMonth({ year: nextMonth.year, month: nextMonth.month })
    const nextKey = toMonthKey(nextMonth.year, nextMonth.month)
    const firstInMonth = sortedBatches.find((batch) => getMonthKeyFromDate(batch.departure_date) === nextKey)
    if (firstInMonth) {
      setSelectedBatchKey(getBatchKey(firstInMonth))
    }
  }

  function handlePrevMonth() {
    if (!canGoPrev) return
    navigateToMonth(addMonths(viewedMonth, -1))
  }

  function handleNextMonth() {
    if (!canGoNext) return
    navigateToMonth(addMonths(viewedMonth, 1))
  }

  function handleSelectBatch(batch) {
    setSelectedBatchKey(getBatchKey(batch))
    const monthKey = getMonthKeyFromDate(batch.departure_date)
    if (monthKey && monthKey !== viewedMonthKey) {
      const [year, month] = monthKey.split('-').map(Number)
      setViewedMonth({ year, month: month - 1 })
    }
  }

  const effectivePrice = activeBatch ? getEffectiveDeparturePrice(activeBatch, packagePrice) : null
  const batchEnquiry = activeBatch
    ? {
        ...enquiryState,
        batchId: activeBatch.id,
        batchSnapshot: {
          departureDate: activeBatch.departure_date,
          returnDate: activeBatch.return_date,
          effectivePrice,
        },
      }
    : enquiryState
  const durationLabel = `${durationDays ?? '—'} days / ${durationNights ?? '—'} nights`
  const viewedMonthLabel = formatMonthYear(viewedMonth)

  return (
    <div className="departure-calendar-card" role="region" aria-label="Upcoming departure dates calendar">
      <div className="departure-calendar-main">
        <div className="departure-calendar-header">
          <button
            type="button"
            className="departure-calendar-nav"
            onClick={handlePrevMonth}
            disabled={!canGoPrev}
            aria-label="Previous month"
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>

          <div className="departure-calendar-month-heading">
            <h3 className="departure-calendar-month-title" aria-live="polite">
              {viewedMonthLabel}
            </h3>
            {viewedMonthBatches.length > 0 && (
              <span className="departure-calendar-month-count">
                <span className="departure-calendar-dot" aria-hidden="true" />
                {viewedMonthBatches.length} {viewedMonthBatches.length === 1 ? 'departure' : 'departures'}
              </span>
            )}
          </div>

          <button
            type="button"
            className="departure-calendar-nav"
            onClick={handleNextMonth}
            disabled={!canGoNext}
            aria-label="Next month"
          >
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>

        {departureMonths.length > 1 && (
          <div
            className="departure-month-strip"
            role="tablist"
            aria-label="Months with departures"
          >
            {departureMonths.map((entry) => {
              const isActiveMonth = entry.key === viewedMonthKey
              const monthFullLabel = formatMonthYear(entry)
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="tab"
                  aria-selected={isActiveMonth}
                  className={isActiveMonth ? 'departure-month-chip is-active' : 'departure-month-chip'}
                  onClick={() => navigateToMonth(entry)}
                  aria-label={`${monthFullLabel}, ${entry.count} ${entry.count === 1 ? 'departure' : 'departures'}`}
                >
                  <span className="departure-month-chip-dot" aria-hidden="true" />
                  <span>{formatMonthChip(entry, spansMultipleYears)}</span>
                </button>
              )
            })}
          </div>
        )}

        <div className="departure-calendar-weekdays" aria-hidden="true">
          {WEEKDAY_LABELS.map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>

        <div className="departure-calendar-grid" role="grid" aria-label={viewedMonthLabel}>
          {gridCells.map((cell) => {
            const startingBatch = cell.inCurrentMonth ? batchesByStartDate.get(cell.iso) : null
            const isSelectedStart = Boolean(
              startingBatch
              && activeBatch
              && getBatchKey(startingBatch) === getBatchKey(activeBatch),
            )
            const isInSelectedSpan = Boolean(
              cell.inCurrentMonth
              && activeBatchSpanSource
              && cell.iso >= activeBatchSpanSource.departure_date
              && cell.iso <= activeBatchSpanSource.return_date,
            )
            const isSelectedRangeEnd = Boolean(
              isInSelectedSpan
              && activeBatchSpanSource
              && cell.iso === activeBatchSpanSource.return_date
              && activeBatchSpanSource.return_date > activeBatchSpanSource.departure_date,
            )
            const isSelectedRangeStart = Boolean(
              isInSelectedSpan
              && activeBatchSpanSource
              && cell.iso === activeBatchSpanSource.departure_date
              && activeBatchSpanSource.return_date > activeBatchSpanSource.departure_date,
            )
            const isInAnyOtherSpan = Boolean(
              cell.inCurrentMonth
              && !isInSelectedSpan
              && !startingBatch
              && sortedBatches.some((batch) => cell.iso > batch.departure_date && cell.iso <= batch.return_date),
            )
            const isToday = cell.inCurrentMonth && cell.iso === today

            const cellClasses = ['departure-calendar-cell']
            if (!cell.inCurrentMonth) cellClasses.push('is-outside')
            if (isInSelectedSpan) cellClasses.push('is-in-selected-span')
            if (isSelectedRangeStart) cellClasses.push('is-span-start')
            if (isSelectedRangeEnd) cellClasses.push('is-span-end')
            if (isInAnyOtherSpan) cellClasses.push('is-in-other-span')
            if (isToday) cellClasses.push('is-today')

            if (startingBatch) {
              const batchPrice = getEffectiveDeparturePrice(startingBatch, packagePrice)
              const ariaLabel = `${formatDepartureDate(startingBatch.departure_date)} to ${formatDepartureDate(startingBatch.return_date)}, ${formatDeparturePrice(batchPrice)}`
              return (
                <div key={cell.iso} className={cellClasses.join(' ')} role="gridcell">
                  <button
                    type="button"
                    className={isSelectedStart ? 'departure-day-button is-selected' : 'departure-day-button'}
                    onClick={() => handleSelectBatch(startingBatch)}
                    aria-pressed={isSelectedStart}
                    aria-label={ariaLabel}
                  >
                    {cell.day}
                  </button>
                </div>
              )
            }

            return (
              <div key={cell.iso} className={cellClasses.join(' ')} role="gridcell">
                <span className="departure-day-label" aria-hidden={!cell.inCurrentMonth}>
                  {cell.day}
                </span>
              </div>
            )
          })}
        </div>

        <div className="departure-calendar-legend" aria-hidden="true">
          <span><i className="legend-dot" />Departure date</span>
          <span><i className="legend-span" />Selected trip</span>
        </div>
      </div>

      <div className="departure-selected-summary">
        {activeBatch ? (
          <>
            <div className="departure-selected-top">
              <span className="departure-selected-label">
                <CalendarDays size={15} aria-hidden="true" />
                Selected batch
              </span>
              <span className="departure-selected-duration">{durationLabel}</span>
            </div>
            <div className="departure-selected-announcement" aria-live="polite">
              <strong className="departure-selected-dates">
                {formatDepartureDate(activeBatch.departure_date)} – {formatDepartureDate(activeBatch.return_date)}
              </strong>
              <div className="departure-selected-price-row">
                <strong className={effectivePrice === null || !Number.isFinite(effectivePrice) ? 'call-for-price' : undefined}>{formatDeparturePrice(effectivePrice)}</strong>
                <span>{priceBasis || 'Per person'}</span>
              </div>
            </div>
            <Link
              className="button departure-selected-cta"
              to="/contact"
              state={{ enquiry: batchEnquiry }}
            >
              Enquire Now <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </>
        ) : (
          <div className="departure-month-empty">
            <p className="departure-month-empty-title">No departures this month</p>
            <p className="departure-month-empty-copy">
              Browse another month to view upcoming departure batches.
            </p>
            {jumpTarget && (
              <button
                type="button"
                className="button button-outline-dark departure-month-jump-button"
                onClick={() => navigateToMonth(jumpTarget)}
              >
                {jumpTarget.direction === 'next' ? 'Jump to ' : 'Back to '}
                {formatMonthYear(jumpTarget)}
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {sortedBatches.length > 0 && (
          <div className="departure-batch-picker">
            <h4 className="departure-batch-picker-title">Upcoming batches</h4>
            <ul className="departure-batch-list">
              {sortedBatches.map((batch) => {
                const isSelected = activeBatch && getBatchKey(batch) === getBatchKey(activeBatch)
                return (
                  <li key={getBatchKey(batch)}>
                    <button
                      type="button"
                      className={`departure-batch-option${isSelected ? ' is-selected' : ''}`}
                      onClick={() => handleSelectBatch(batch)}
                      aria-pressed={Boolean(isSelected)}
                    >
                      <span>{formatDepartureDate(batch.departure_date)} – {formatDepartureDate(batch.return_date)}</span>
                      <span>{formatDeparturePrice(getEffectiveDeparturePrice(batch, packagePrice))}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
