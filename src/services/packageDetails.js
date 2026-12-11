export function parseTextEntries(value) {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const entries = source.flatMap((entry) => (
    typeof entry === 'string' ? entry.split(/\r?\n/) : []
  )).map((entry) => entry.trim()).filter(Boolean)

  return [...new Set(entries)]
}
