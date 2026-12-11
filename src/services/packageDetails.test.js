import { describe, expect, it } from 'vitest'
import { parseTextEntries } from './packageDetails'

describe('package details helpers', () => {
  it('splits multiline list fields without splitting ordinary sentences', () => {
    expect(parseTextEntries([
      'Airport pickup. Hotel stay included.\nDaily breakfast.',
      'Airport pickup. Hotel stay included.',
      '',
    ])).toEqual([
      'Airport pickup. Hotel stay included.',
      'Daily breakfast.',
    ])
    expect(parseTextEntries('Booking deposit required.\nBalance due before travel.'))
      .toEqual(['Booking deposit required.', 'Balance due before travel.'])
  })
})
