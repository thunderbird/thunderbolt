/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { isTimestampBound } from '@shared/timestamp-bounds'
import { describe, expect, it } from 'bun:test'
import { toDayInput } from '../audit-log/audit-date-range'
import { toUsageRangeEnd } from './usage-date-range'

describe('toUsageRangeEnd', () => {
  it("is the last microsecond of the local day, which the server's inclusive bound then covers", () => {
    const end = toUsageRangeEnd('2026-11-17')

    expect(new Date(end.replace(/(\.\d{3})\d{3}/, '$1')).getTime()).toBe(
      new Date(2026, 10, 17, 23, 59, 59, 999).getTime(),
    )
    expect(end).toEndWith('999999Z')
  })

  it('covers the hour a clock change repeats at the end of the day', () => {
    const zone = process.env.TZ
    // Santiago turns its clocks back at midnight on 5 April 2026, so 4 April's last hour happens twice.
    process.env.TZ = 'America/Santiago'
    try {
      expect(toUsageRangeEnd('2026-04-04')).toBe('2026-04-05T03:59:59.999999Z')
    } finally {
      process.env.TZ = zone ?? 'UTC'
    }
  })

  it('stops at the end of a day whose midnight a clock change skips', () => {
    const zone = process.env.TZ
    // Santiago springs forward at midnight on 6 September 2026, so that day starts at 01:00.
    process.env.TZ = 'America/Santiago'
    try {
      expect(toUsageRangeEnd('2026-09-06')).toBe('2026-09-07T02:59:59.999999Z')
    } finally {
      process.env.TZ = zone ?? 'UTC'
    }
  })

  it('is a bound the server accepts, and reads back as the same day', () => {
    const end = toUsageRangeEnd('2026-11-17')

    expect(isTimestampBound(end)).toBe(true)
    expect(toDayInput(end)).toBe('2026-11-17')
  })
})
