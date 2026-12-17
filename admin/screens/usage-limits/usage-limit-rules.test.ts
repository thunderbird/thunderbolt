/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { usageLimitMaxCents } from '@shared/usage-limits'
import { centsToDollarsText, highestGroupLimit, memberLimitCents, parseDollarsToCents } from './usage-limit-rules'

describe('parseDollarsToCents', () => {
  it('reads whole dollars and up to two decimals as cents', () => {
    expect(parseDollarsToCents('150')).toBe(15000)
    expect(parseDollarsToCents(' 150.5 ')).toBe(15050)
    expect(parseDollarsToCents('0.01')).toBe(1)
    expect(parseDollarsToCents('1000000')).toBe(usageLimitMaxCents)
  })

  it('refuses zero, too many decimals, signs, separators and amounts above the maximum', () => {
    for (const text of ['', '0', '0.00', '1.234', '-5', '1,000', '$5', 'abc', '1000000.01', '1e3']) {
      expect(parseDollarsToCents(text)).toBeNull()
    }
  })
})

describe('centsToDollarsText', () => {
  it('drops the decimals of whole dollars and keeps two otherwise', () => {
    expect(centsToDollarsText(15000)).toBe('150')
    expect(centsToDollarsText(15050)).toBe('150.50')
    expect(centsToDollarsText(1)).toBe('0.01')
  })
})

describe('highestGroupLimit', () => {
  const groups = [
    { id: 'a', name: 'Sales' },
    { id: 'b', name: 'Engineering' },
    { id: 'c', name: 'Ops' },
  ]
  const limits: Record<string, number> = { a: 10000, b: 20000 }

  it('picks the group with the highest limit', () => {
    expect(highestGroupLimit(groups, (id) => limits[id] ?? null)).toEqual({
      groupId: 'b',
      name: 'Engineering',
      cents: 20000,
    })
  })

  it('is null when no group has a limit', () => {
    expect(highestGroupLimit(groups, () => null)).toBeNull()
    expect(highestGroupLimit([], () => 5)).toBeNull()
  })
})

describe('memberLimitCents', () => {
  const group = { groupId: 'g1', name: 'Engineering', cents: 20000 }

  it("uses the member's own limit, else their group's, else none", () => {
    expect(memberLimitCents({ limit: { memberCents: 5000, group } })).toBe(5000)
    expect(memberLimitCents({ limit: { memberCents: null, group } })).toBe(20000)
    expect(memberLimitCents({ limit: { memberCents: null, group: null } })).toBeNull()
  })
})
