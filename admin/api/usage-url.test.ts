/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { parseUsagePeriod, parseUsageSearch, parseUsageTab, usagePath } from './usage-url'

describe('usage URL', () => {
  it('links to the unfiltered screen', () => {
    expect(usagePath()).toBe('/admin/usage')
  })

  it('round-trips every filter', () => {
    const filters = { userId: 'u1', from: '2026-11-01T00:00:00.000Z', to: '2026-11-17T23:59:59.999Z' }
    expect(parseUsageSearch(new URL(usagePath(filters), 'http://app.test').searchParams)).toEqual(filters)
  })

  it('writes only the filters that are set', () => {
    expect(usagePath({ userId: 'u 1' })).toBe('/admin/usage?userId=u+1')
  })

  it.each([
    ['a bare day', '2026-06-01'],
    ['no offset', '2026-06-01T00:00:00'],
    ['a day the calendar lacks', '2026-02-29T00:00:00Z'],
    ['seven fractional digits', '2026-06-01T00:00:00.1234567Z'],
  ])('drops a bound the server would refuse: %s', (_, bound) => {
    expect(parseUsageSearch(new URLSearchParams({ userId: 'u1', from: bound, to: bound }))).toEqual({ userId: 'u1' })
  })

  it('keeps a bound with six fractional digits and an offset as written', () => {
    const bounds = { from: '2026-06-01T00:00:00.000001+05:30', to: '2026-06-01T23:59:59.999999-03:00' }
    expect(parseUsageSearch(new URLSearchParams(bounds))).toEqual(bounds)
  })

  it('drops a member id longer than the server takes', () => {
    expect(parseUsageSearch(new URLSearchParams({ userId: 'u'.repeat(256) }))).toEqual({})
    expect(parseUsageSearch(new URLSearchParams({ userId: 'u'.repeat(255) }))).toEqual({ userId: 'u'.repeat(255) })
  })

  it('drops a range that ends before it starts, keeping the other filters', () => {
    const search = new URLSearchParams({
      userId: 'u1',
      from: '2026-12-15T00:00:00.000Z',
      to: '2026-12-05T23:59:59.999Z',
    })
    expect(parseUsageSearch(search)).toEqual({ userId: 'u1' })
  })

  it('drops empty values, unknown names and a bound that is not a date', () => {
    const search = new URLSearchParams('?userId=&from=not-a-date&cursor=x&to=2026-11-17T23:59:59.999Z')
    expect(parseUsageSearch(search)).toEqual({
      to: '2026-11-17T23:59:59.999Z',
    })
  })

  it('writes a tab other than the overview and reads it back, never into the filters', () => {
    const path = usagePath({ from: '2026-11-01T00:00:00.000Z', tab: 'limits' })
    const params = new URL(path, 'http://app.test').searchParams
    expect(parseUsageTab(params)).toBe('limits')
    expect(parseUsageSearch(params)).toEqual({ from: '2026-11-01T00:00:00.000Z' })
    expect(usagePath({ tab: 'overview' })).toBe('/admin/usage')
  })

  it('reads a missing or unknown tab as the overview', () => {
    expect(parseUsageTab(new URLSearchParams())).toBe('overview')
    expect(parseUsageTab(new URLSearchParams('tab=billing'))).toBe('overview')
  })

  it('writes the preset and reads it back, never into the filters', () => {
    const path = usagePath({ from: '2027-01-01T00:00:00.000Z', userId: 'u1', period: 'yearToDate' })
    const params = new URL(path, 'http://app.test').searchParams
    expect(parseUsagePeriod(params)).toBe('yearToDate')
    expect(parseUsageSearch(params)).toEqual({ from: '2027-01-01T00:00:00.000Z', userId: 'u1' })
    expect(usagePath({ period: 'last30Days' })).toBe('/admin/usage?period=last30Days')
  })

  it('reads a missing or unknown preset as none', () => {
    expect(parseUsagePeriod(new URLSearchParams())).toBeUndefined()
    expect(parseUsagePeriod(new URLSearchParams('period=decade'))).toBeUndefined()
  })
})
