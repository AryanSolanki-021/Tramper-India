export const WEEKDAY_LABELS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']

export function parseIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null
  const [year, month, day] = dateStr.split('-').map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (
    Number.isNaN(parsed.getTime())
    || parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    return null
  }
  return { year, month: month - 1, day }
}

export function toMonthKey(year, month) {
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`
}

export function parseMonthKey(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}$/.test(key)) return null
  const [year, month] = key.split('-').map(Number)
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null
  return { year, month: month - 1 }
}

export function addMonths({ year, month }, delta) {
  const total = year * 12 + month + delta
  const nextYear = Math.floor(total / 12)
  const nextMonth = ((total % 12) + 12) % 12
  return { year: nextYear, month: nextMonth }
}

export function compareMonths(left, right) {
  return (left.year * 12 + left.month) - (right.year * 12 + right.month)
}

export function formatMonthYear({ year, month }) {
  return new Intl.DateTimeFormat('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month, 1)))
}

export function formatMonthChip({ year, month }, includeYear = false) {
  const label = new Intl.DateTimeFormat('en-IN', {
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month, 1)))
  return includeYear ? `${label} '${String(year).slice(-2)}` : label
}

export function getMonthKeyFromDate(dateStr) {
  const parsed = parseIsoDate(dateStr)
  return parsed ? toMonthKey(parsed.year, parsed.month) : null
}

export function normalizeBatches(batches = []) {
  return [...batches]
    .filter((batch) => parseIsoDate(batch?.departure_date) && parseIsoDate(batch?.return_date) && batch.return_date >= batch.departure_date)
    .sort((left, right) => left.departure_date.localeCompare(right.departure_date))
}

export function getInitialCalendarState(batches = [], todayIso) {
  const sorted = normalizeBatches(batches)
  const todayParsed = parseIsoDate(todayIso)
  const fallbackMonth = todayParsed
    ? { year: todayParsed.year, month: todayParsed.month }
    : { year: new Date().getUTCFullYear(), month: new Date().getUTCMonth() }

  const earliestUpcoming = sorted.find((batch) => !todayIso || batch.departure_date >= todayIso) || null

  if (!earliestUpcoming) {
    return {
      initialMonth: fallbackMonth,
      initialBatchId: null,
    }
  }

  const startParsed = parseIsoDate(earliestUpcoming.departure_date)
  return {
    initialMonth: startParsed ? { year: startParsed.year, month: startParsed.month } : fallbackMonth,
    initialBatchId: earliestUpcoming.id ?? earliestUpcoming.departure_date,
  }
}

export function getNavigationBounds(batches = [], todayIso) {
  const sorted = normalizeBatches(batches)
  const todayParsed = parseIsoDate(todayIso)
  const baseMonth = todayParsed
    ? { year: todayParsed.year, month: todayParsed.month }
    : { year: new Date().getUTCFullYear(), month: new Date().getUTCMonth() }

  let minMonth = baseMonth
  let maxMonth = addMonths(baseMonth, 11)

  if (sorted.length > 0) {
    const firstParsed = parseIsoDate(sorted[0].departure_date)
    const lastParsed = parseIsoDate(sorted[sorted.length - 1].return_date)
      || parseIsoDate(sorted[sorted.length - 1].departure_date)

    if (firstParsed) {
      const firstMonth = { year: firstParsed.year, month: firstParsed.month }
      if (compareMonths(firstMonth, minMonth) < 0) minMonth = firstMonth
    }
    if (lastParsed) {
      const lastMonth = { year: lastParsed.year, month: lastParsed.month }
      if (compareMonths(lastMonth, maxMonth) > 0) maxMonth = lastMonth
    }
    const minSpanEnd = addMonths(minMonth, 11)
    if (compareMonths(minSpanEnd, maxMonth) > 0) maxMonth = minSpanEnd
  }

  return { minMonth, maxMonth }
}

export function getDepartureMonthSummaries(batches = []) {
  const byMonth = new Map()
  for (const batch of normalizeBatches(batches)) {
    const monthKey = getMonthKeyFromDate(batch.departure_date)
    if (!monthKey) continue
    const existing = byMonth.get(monthKey)
    if (existing) {
      existing.count += 1
      existing.batches.push(batch)
    } else {
      const parsed = parseMonthKey(monthKey)
      byMonth.set(monthKey, {
        key: monthKey,
        year: parsed.year,
        month: parsed.month,
        count: 1,
        batches: [batch],
      })
    }
  }
  return [...byMonth.values()].sort((left, right) => compareMonths(left, right))
}

export function findJumpDepartureMonth(departureMonths = [], currentMonth) {
  if (!departureMonths.length) return null
  const next = departureMonths.find((entry) => compareMonths(entry, currentMonth) > 0)
  if (next) return { ...next, direction: 'next' }
  const previous = [...departureMonths].reverse().find((entry) => compareMonths(entry, currentMonth) < 0)
  return previous ? { ...previous, direction: 'prev' } : null
}

/**
 * Always produces exactly 42 cells (6 rows x 7 columns) so the calendar
 * height remains stable across every month.
 */
export function buildMonthGrid({ year, month }) {
  const firstDayUtc = new Date(Date.UTC(year, month, 1))
  const startWeekday = firstDayUtc.getUTCDay()
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const cells = []

  for (let index = 0; index < 42; index += 1) {
    const dayOffset = index - startWeekday
    const cellDate = new Date(Date.UTC(year, month, 1 + dayOffset))
    const cellYear = cellDate.getUTCFullYear()
    const cellMonth = cellDate.getUTCMonth()
    const cellDay = cellDate.getUTCDate()
    const iso = `${String(cellYear).padStart(4, '0')}-${String(cellMonth + 1).padStart(2, '0')}-${String(cellDay).padStart(2, '0')}`
    const inCurrentMonth = dayOffset >= 0 && dayOffset < daysInMonth

    cells.push({
      iso,
      day: cellDay,
      weekday: index % 7,
      inCurrentMonth,
    })
  }

  return cells
}
