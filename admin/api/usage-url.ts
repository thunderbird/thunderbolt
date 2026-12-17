/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { UsageQuery } from '@shared/admin-api'
import { isTimestampBound, usageUserIdMaxLength } from '@shared/timestamp-bounds'

const filterNames = ['userId', 'from', 'to'] as const

/** The usage screen's tabs, the first being the default a URL leaves out. */
export const usageTabs = ['overview', 'members', 'limits', 'settings'] as const

export type UsageTab = (typeof usageTabs)[number]

/** A usage URL's state: the filters the reads take, and the tab. */
export type UsageSearch = UsageQuery & { tab?: UsageTab }

/** Whether a value is one the usage routes accept for the filter `name`, so a link never makes both reads fail. */
const isAccepted = (name: (typeof filterNames)[number], value: string) =>
  name === 'userId' ? value.length <= usageUserIdMaxLength : isTimestampBound(value)

/** The usage screen, filtered by `query` (e.g. one member's) on `query.tab`. Read back with `parseUsageSearch` and `parseUsageTab`. */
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
  const search = params.toString()
  return search ? `/admin/usage?${search}` : '/admin/usage'
}

/**
 * The filters in a usage URL's search, as `usagePath` writes them. Unknown names, empty values and values the server
 * would refuse are dropped, and so is a range that ends before it starts, which leaves the default period.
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
