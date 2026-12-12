/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { decodeCursor, decodeTimestampCursor, encodeCursor } from './pagination'

describe('decodeTimestampCursor', () => {
  it('keeps every microsecond digit', () => {
    expect(decodeTimestampCursor(encodeCursor(['2024-02-29 23:59:59.123456', 'id']))).toEqual([
      '2024-02-29 23:59:59.123456',
      'id',
    ])
  })

  it('refuses a cursor with characters outside base64url, which Buffer would skip', () => {
    expect(decodeTimestampCursor(`${encodeCursor(['2026-03-01 10:00:00', 'id'])}!`)).toBeNull()
  })

  it('refuses a cursor whose id holds a NUL, which Postgres text cannot store', () => {
    expect(decodeTimestampCursor(encodeCursor(['2026-03-01 10:00:00', 'i\0d']))).toBeNull()
    expect(decodeCursor(encodeCursor(['a', 'b\0']), 2)).toBeNull()
  })

  it.each([
    '2026-02-29 10:00:00',
    '2026-04-31 10:00:00',
    '2026-03-01 25:00:00',
    '2026-03-01 10:60:00',
    '0000-01-01 10:00:00',
  ])('refuses %s, which the calendar or the clock lacks', (at) => {
    expect(decodeTimestampCursor(encodeCursor([at, 'id']))).toBeNull()
  })
})
