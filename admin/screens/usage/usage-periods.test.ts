/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { toUsageRangeEnd } from './usage-date-range'
import { usagePeriodBounds, usagePeriodOf, usagePeriodRange } from './usage-periods'

const now = new Date(2026, 11, 16, 15, 30)
const start = (year: number, month: number, day: number) => new Date(year, month, day).toISOString()

describe('usage periods', () => {
  it("bounds each preset on the local calendar, leaving out the bounds the server's defaults cover", () => {
    expect(usagePeriodBounds(now)).toEqual({
      monthToDate: { from: start(2026, 11, 1) },
      last30Days: {},
      pastMonth: { from: start(2026, 10, 1), to: toUsageRangeEnd('2026-11-30') },
      quarterToDate: { from: start(2026, 9, 1) },
      yearToDate: { from: start(2026, 0, 1) },
      pastYear: { from: start(2025, 11, 17) },
    })
  })

  it('rolls the past month and the quarter back across a year', () => {
    const january = usagePeriodBounds(new Date(2027, 0, 10))
    expect(january.pastMonth).toEqual({ from: start(2026, 11, 1), to: toUsageRangeEnd('2026-12-31') })
    expect(january.quarterToDate).toEqual({ from: start(2027, 0, 1) })
  })

  it('names the preset a query is, and custom for any other bounds', () => {
    expect(usagePeriodOf({}, now)).toBe('last30Days')
    expect(usagePeriodOf({ userId: 'u1', from: start(2026, 11, 1) }, now)).toBe('monthToDate')
    expect(usagePeriodOf({ from: start(2026, 11, 2) }, now)).toBe('custom')
    expect(usagePeriodOf({ from: start(2026, 11, 1), to: toUsageRangeEnd('2026-12-10') }, now)).toBe('custom')
  })

  it('reads a missing bound as the server does: up to now, from 30 days before the end', () => {
    expect(usagePeriodRange({}, now)).toEqual({ start: new Date(now.getTime() - 30 * 86_400_000), end: now })
    const to = '2026-11-30T23:59:59.999999Z'
    expect(usagePeriodRange({ to }, now).end.toISOString()).toBe('2026-11-30T23:59:59.999Z')
  })
})
