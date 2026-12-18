/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { UsageQuery } from '@shared/admin-api'
import { isTimestampBound, usageUserIdMaxLength } from '@shared/timestamp-bounds'

const filterNames = ['userId', 'from', 'to'] as const

/** The usage screen's tabs, the first being the default a URL leaves out. */
export const usageTabs = ['overview', 'members', 'limits', 'settings'] as const

export type UsageTab = (typeof usageTabs)[number]

/** The preset periods the usage screen offers. */
export const usagePeriods = [
  'monthToDate',
  'last30Days',
  'pastMonth',
  'quarterToDate',
  'yearToDate',
  'pastYear',
] as const

export type UsagePeriod = (typeof usagePeriods)[number]

/**
 * A usage URL's state: the filters the reads take, the tab, and the preset that set the period. Presets can share
 * bounds (in January the year and the month to date are one range), so only the URL can tell which one was picked.
 */
export type UsageSearch = UsageQuery & { tab?: UsageTab; period?: UsagePeriod }

/** Whether a value is one the usage routes accept for the filter `name`, so a link never makes both reads fail. */
const isAccepted = (name: (typeof filterNames)[number], value: string) =>
  name === 'userId' ? value.length <= usageUserIdMaxLength : isTimestampBound(value)

/**
 * The usage screen, filtered by `query` (e.g. one member's) on `query.tab`, naming `query.period`. Read back with
 * `parseUsageSearch`, `parseUsageTab` and `parseUsagePeriod`.
 */
export const usagePath = (query: UsageSearch = {}): string => {
  const params = new URLSearchParams()
  for (const name of filterNames) {
    const value = query[name]
    if (value) {
      params.set(name, value)
    }
  }
  if (query.tab && query.tab !== 'overview') {
    params.set('tab', query.tab)
  }
  if (query.period) {
    params.set('period', query.period)
  }
  const search = params.toString()
  return search ? `/admin/usage?${search}` : '/admin/usage'
}

/**
 * The filters in a usage URL's search, as `usagePath` writes them, which the reads send to the server. The tab and
 * the preset are not filters and have readers of their own. Unknown names, empty values and values the server would
 * refuse are dropped, and so is a range that ends before it starts, which leaves the default period.
 */
export const parseUsageSearch = (params: URLSearchParams): UsageQuery => {
  const filters: UsageQuery = {}
  for (const name of filterNames) {
    const value = params.get(name)
    if (value && isAccepted(name, value)) {
      filters[name] = value
    }
  }
  if (filters.from && filters.to && Date.parse(filters.from) > Date.parse(filters.to)) {
    delete filters.from
    delete filters.to
  }
  return filters
}

/** The tab in a usage URL's search; the overview for none or an unknown one. */
export const parseUsageTab = (params: URLSearchParams): UsageTab =>
  usageTabs.find((tab) => tab === params.get('tab')) ?? 'overview'

/** The preset a usage URL's search names, if it names a known one. */
export const parseUsagePeriod = (params: URLSearchParams): UsagePeriod | undefined =>
  usagePeriods.find((period) => period === params.get('period'))
