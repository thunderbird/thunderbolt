/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { UsageQuery } from '@shared/admin-api'
import { isTimestampBound, usageUserIdMaxLength } from '@shared/timestamp-bounds'

const filterNames = ['userId', 'from', 'to'] as const

/** Whether a value is one the usage routes accept for the filter `name`, so a link never makes both reads fail. */
const isAccepted = (name: (typeof filterNames)[number], value: string) =>
  name === 'userId' ? value.length <= usageUserIdMaxLength : isTimestampBound(value)

/** The usage screen, filtered by `query`: e.g. one member's. Read back with `parseUsageSearch`. */
export const usagePath = (query: UsageQuery = {}): string => {
  const params = new URLSearchParams()
  for (const name of filterNames) {
    const value = query[name]
    if (value) {
      params.set(name, value)
    }
  }
  const search = params.toString()
  return search ? `/admin/usage?${search}` : '/admin/usage'
}

/** The filters in a usage URL's search, as `usagePath` writes them. Unknown names, empty values and values the server would refuse are dropped. */
export const parseUsageSearch = (params: URLSearchParams): UsageQuery => {
  const filters: UsageQuery = {}
  for (const name of filterNames) {
    const value = params.get(name)
    if (value && isAccepted(name, value)) {
      filters[name] = value
    }
  }
  return filters
}
