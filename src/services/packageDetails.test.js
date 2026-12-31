import { describe, expect, it } from 'vitest'
import { parseDescriptionLines, parseTextEntries } from './packageDetails'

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

  it('parses description lines, removes empty lines, and strips leading bullet markers', () => {
    expect(parseDescriptionLines(
      '  First highlight  \n\n- Second highlight\n• Third highlight\n* Fourth highlight\n',
    )).toEqual([
      'First highlight',
      'Second highlight',
      'Third highlight',
      'Fourth highlight',
    ])
    expect(parseDescriptionLines('Single-line summary.')).toEqual(['Single-line summary.'])
    expect(parseDescriptionLines('   \n  ')).toEqual([])
    expect(parseDescriptionLines(null)).toEqual([])
  })
})
