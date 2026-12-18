/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  centsToNanoUsd,
  effectiveMonthlyLimitCents,
  nextMonthStartDayUtc,
  nextMonthStartUtc,
  usageLimitPercent,
  usageLimitRatio,
} from './usage-limits'

describe('usage limits', () => {
  it('prefers the member limit, then the highest group limit, then none', () => {
    expect(effectiveMonthlyLimitCents(5_000, [20_000])).toBe(5_000)
    expect(effectiveMonthlyLimitCents(null, [10_000, 20_000, 15_000])).toBe(20_000)
    expect(effectiveMonthlyLimitCents(null, [])).toBeNull()
  })

  it('bounds the month in UTC, whatever the local offset', () => {
    const lateOnTheLastDay = new Date('2026-12-31T23:30:00-05:00')
    expect(nextMonthStartUtc(new Date('2026-12-16T12:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z')
    expect(nextMonthStartDayUtc(lateOnTheLastDay)).toBe('2027-02-01')
  })

  it('converts cents to nano-dollars exactly', () => {
    expect(centsToNanoUsd(15_000)).toBe(150_000_000_000n)
  })

  it('measures the share of the limit spent', () => {
    expect(usageLimitRatio('0', null)).toBeNull()
    expect(usageLimitRatio('500000000', 10)).toBe(5)
    expect(usageLimitRatio('80000000', 10)).toBe(0.8)
    expect(usageLimitRatio(80_000_000n, 10)).toBe(0.8)
  })

  it('rounds the percent spent down, so only a reached limit reads 100', () => {
    expect(usageLimitPercent(0.8399)).toBe(83)
    expect(usageLimitPercent(0.29)).toBe(29)
    expect(usageLimitPercent(0.9999)).toBe(99)
    expect(usageLimitPercent(1)).toBe(100)
    expect(usageLimitPercent(5)).toBe(100)
  })
})
