/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { diffWords, type DiffSegment } from './diff-words'

const join = (segments: DiffSegment[], ...types: DiffSegment['type'][]) =>
  segments
    .filter(({ type }) => types.includes(type))
    .map(({ text }) => text)
    .join('')

describe('diffWords', () => {
  it('marks only the words that changed', () => {
    expect(diffWords('Summarize the weekly report in bullets', 'Summarize the monthly report in bullets')).toEqual([
      { type: 'same', text: 'Summarize the ' },
      { type: 'removed', text: 'weekly' },
      { type: 'added', text: 'monthly' },
      { type: 'same', text: ' report in bullets' },
    ])
  })

  it('shows a pure addition and a pure deletion', () => {
    expect(diffWords('a b', 'a b c')).toEqual([
      { type: 'same', text: 'a b' },
      { type: 'added', text: ' c' },
    ])
    expect(diffWords('a b c', 'a c')).toEqual([
      { type: 'same', text: 'a ' },
      { type: 'removed', text: 'b ' },
      { type: 'same', text: 'c' },
    ])
  })

  it('keeps unchanged text between two edits', () => {
    const segments = diffWords('one two three four five', 'one 2 three four 5')

    expect(join(segments, 'same', 'removed')).toBe('one two three four five')
    expect(join(segments, 'same', 'added')).toBe('one 2 three four 5')
    expect(segments.filter(({ type }) => type === 'same').map(({ text }) => text)).toEqual(['one ', ' three four '])
  })

  it('reconstructs both texts across lines and handles empty input', () => {
    const before = 'Step 1\nDo x\n\nStep 2\nDo y'
    const after = 'Step 1\nDo z\n\nStep 2\nDo y\nStep 3'
    const segments = diffWords(before, after)

    expect(join(segments, 'same', 'removed')).toBe(before)
    expect(join(segments, 'same', 'added')).toBe(after)
    expect(diffWords('', 'new')).toEqual([{ type: 'added', text: 'new' }])
    expect(diffWords('old', '')).toEqual([{ type: 'removed', text: 'old' }])
  })

  it('falls back to a whole replacement for very large inputs', () => {
    const before = Array.from({ length: 2500 }, (_, i) => `a${i}`).join(' ')
    const after = Array.from({ length: 2500 }, (_, i) => `b${i}`).join(' ')

    expect(diffWords(before, after).map(({ type }) => type)).toEqual(['removed', 'added'])
  })
})
