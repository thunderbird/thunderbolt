/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { isRealDateTime, isTimestampBound } from './timestamp-bounds'

describe('isTimestampBound', () => {
  it.each([
    ['UTC', '2026-06-01T00:00:00Z'],
    ['an offset', '2026-06-01T00:00:00+05:30'],
    ['the widest offsets', '2026-06-01T00:00:00-15:59'],
    ['six fractional digits', '2026-06-01T23:59:59.999999Z'],
    ['one fractional digit', '2026-06-01T00:00:00.1Z'],
    ['a leap day', '2028-02-29T00:00:00Z'],
    ['the first year', '0001-01-01T00:00:00Z'],
  ])('accepts %s', (_, bound) => {
    expect(isTimestampBound(bound)).toBe(true)
  })

  it.each([
    ['a date alone', '2026-06-01'],
    ['no offset', '2026-06-01T00:00:00'],
    ['a day the calendar lacks', '2026-02-29T00:00:00Z'],
    ['more than six fractional digits', '2026-06-01T00:00:00.1234567Z'],
    ['year 0000', '0000-06-01T00:00:00Z'],
    ['no value', ''],
    ['an offset past 15 hours', '2026-06-01T00:00:00+16:00'],
    ['an hour 24', '2026-06-01T24:00:00Z'],
    ['extra text', `2026-06-01T00:00:00Z${'0'.repeat(64)}`],
  ])('refuses %s', (_, bound) => {
    expect(isTimestampBound(bound)).toBe(false)
  })
})

describe('isRealDateTime', () => {
  it('names a moment the calendar has', () => {
    expect(isRealDateTime('2026-02-28', '23:59:59')).toBe(true)
    expect(isRealDateTime('2026-02-30', '00:00:00')).toBe(false)
    expect(isRealDateTime('0000-01-01', '00:00:00')).toBe(false)
  })
})
