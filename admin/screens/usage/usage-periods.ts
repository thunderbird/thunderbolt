/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { toDate } from '@/i18n/format'
import type { UsageQuery } from '@shared/admin-api'
import { type UsagePeriod, usagePeriods } from '../../api/usage-url'
import { toLocalDay } from '../../components/date-field'
import { toUsageRangeEnd } from './usage-date-range'

type Bounds = Pick<UsageQuery, 'from' | 'to'>

const dayMs = 24 * 60 * 60 * 1000

/** Local midnight of a calendar day, as the `from` bound; `Date` rolls an overflowing day or month over. */
const localStart = (year: number, month: number, day: number) => new Date(year, month, day).toISOString()

/**
 * The bounds of each preset period on `now`'s local calendar. A period up to today leaves `to` out, so the server
 * reads up to now and the URL still names the same period tomorrow. The last 30 days leave both out: the server's default.
 */
export const usagePeriodBounds = (now: Date) => {
  const year = now.getFullYear()
  const month = now.getMonth()
  return {
    monthToDate: { from: localStart(year, month, 1) },
    last30Days: {},
    pastMonth: {
      from: localStart(year, month - 1, 1),
      to: toUsageRangeEnd(toLocalDay(new Date(year, month, 0))),
    },
    quarterToDate: { from: localStart(year, month - (month % 3), 1) },
    yearToDate: { from: localStart(year, 0, 1) },
    pastYear: { from: localStart(year - 1, month, now.getDate() + 1) },
  } satisfies Record<UsagePeriod, Bounds>
}

/**
 * Which preset `query`'s period is, or `'custom'` for bounds no preset writes. Presets can share bounds (in January
 * the year and the month to date are one range), so the `named` preset wins while its bounds still match; without
 * one, as in a link that names no preset, the first preset with those bounds does.
 */
export const usagePeriodOf = (query: UsageQuery, now: Date, named?: UsagePeriod): UsagePeriod | 'custom' => {
  const bounds: Record<UsagePeriod, Bounds> = usagePeriodBounds(now)
  const matches = (period: UsagePeriod) => bounds[period].from === query.from && bounds[period].to === query.to
  if (named && matches(named)) {
    return named
  }
  return usagePeriods.find(matches) ?? 'custom'
}

/** The first and last moment of a period, for its label: a missing bound reads as the server reads it. */
export const usagePeriodRange = (bounds: Bounds, now: Date) => {
  const end = bounds.to ? toDate(bounds.to) : now
  return { start: bounds.from ? toDate(bounds.from) : new Date(end.getTime() - 30 * dayMs), end }
}
