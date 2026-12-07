/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { isContextWindow, parseContextWindow } from './context-window.ts'

describe('parseContextWindow', () => {
  test('reads a whole number of tokens, with or without digit separators', () => {
    expect(parseContextWindow('32768')).toBe(32_768)
    expect(parseContextWindow(' 32_768 ')).toBe(32_768)
    expect(parseContextWindow('1,000,000')).toBe(1_000_000)
  })

  test('rejects zero, negatives, fractions, units and other text', () => {
    for (const text of ['', '0', '-1', '32768.5', '32k', '1e6', 'lots', '99999999999999999999']) {
      expect(parseContextWindow(text)).toBeNull()
    }
  })
})

describe('isContextWindow', () => {
  test('accepts only positive safe integers', () => {
    expect(isContextWindow(8_192)).toBeTrue()
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '8192', null]) {
      expect(isContextWindow(value)).toBeFalse()
    }
  })
})
