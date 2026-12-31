export function parseTextEntries(value) {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const entries = source.flatMap((entry) => (
    typeof entry === 'string' ? entry.split(/\r?\n/) : []
  )).map((entry) => entry.trim()).filter(Boolean)

  return [...new Set(entries)]
}

export function parseDescriptionLines(value) {
  if (typeof value !== 'string') return []
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^(?:[-•*–—]+\s*)+/, '').trim())
    .filter(Boolean)
}
