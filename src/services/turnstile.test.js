import { describe, expect, it } from 'vitest'
import { getTurnstileSize } from './turnstile'

describe('Turnstile responsive sizing', () => {
  it('uses flexible sizing when the container can fit its minimum width', () => {
    expect(getTurnstileSize(300)).toBe('flexible')
    expect(getTurnstileSize(440)).toBe('flexible')
  })

  it('uses compact sizing when the available width is narrower', () => {
    expect(getTurnstileSize(299)).toBe('compact')
    expect(getTurnstileSize(150)).toBe('compact')
  })
})
