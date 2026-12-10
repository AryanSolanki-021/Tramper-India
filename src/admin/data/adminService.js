import { packages as seedPackages } from '../../data/packages'
import { destinations as seedDestinations } from '../../data/destinations'

const STORAGE = {
  packages: 'tramper-admin-packages',
  destinations: 'tramper-admin-destinations',
}

const clone = (value) => JSON.parse(JSON.stringify(value))

function read(key, fallback) {
  try {
    const value = localStorage.getItem(key)
    return value ? JSON.parse(value) : clone(fallback)
  } catch {
    return clone(fallback)
  }
}

function write(key, value) {
  localStorage.setItem(key, JSON.stringify(value))
  return clone(value)
}

const normalizedPackages = seedPackages.map((item) => ({
  ...item,
  status: item.published ? 'Published' : 'Draft',
  archived: false,
  price: item.startingPrice === '₹—' ? '' : item.startingPrice,
  priceBasis: 'Per person',
  detailedDescription: item.shortDescription,
  itinerary: [{ day: 1, title: 'Arrival and orientation', description: 'Add the first day itinerary details.' }],
  gallery: [item.image],
  inclusions: ['Accommodation', 'Local assistance'],
  exclusions: ['Personal expenses'],
  notes: ['Development placeholder details.'],
  pricingTerms: 'Final terms to be confirmed.',
  updatedAt: '2026-11-22',
}))

export function getPackages() { return read(STORAGE.packages, normalizedPackages) }
export function getPackageById(id) { return getPackages().find((item) => item.id === id || item.slug === id) || null }
export function createPackage(input) {
  const items = getPackages()
  const id = `pkg-${Date.now()}`
  const item = { ...input, id, slug: input.slug || input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''), archived: false, updatedAt: new Date().toISOString().slice(0, 10) }
  write(STORAGE.packages, [...items, item])
  return item
}
export function updatePackage(id, input) {
  const items = getPackages()
  const updated = items.map((item) => item.id === id ? { ...item, ...input, updatedAt: new Date().toISOString().slice(0, 10) } : item)
  write(STORAGE.packages, updated)
  return updated.find((item) => item.id === id)
}
export function archivePackage(id) {
  const items = getPackages()
  const updated = items.map((item) => item.id === id ? { ...item, archived: true, updatedAt: new Date().toISOString().slice(0, 10) } : item)
  write(STORAGE.packages, updated)
  return updated.find((item) => item.id === id)
}

const normalizedDestinations = seedDestinations.map((item, index) => ({
  ...item,
  description: item.tagline,
  popular: true,
  published: true,
  order: index + 1,
}))
export function getDestinations() { return read(STORAGE.destinations, normalizedDestinations) }

