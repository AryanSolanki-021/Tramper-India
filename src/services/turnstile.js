const FLEXIBLE_MINIMUM_WIDTH = 300

export function getTurnstileSize(containerWidth) {
  return containerWidth >= FLEXIBLE_MINIMUM_WIDTH ? 'flexible' : 'compact'
}
