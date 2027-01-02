/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { toDate } from '@/i18n/format'

/**
 * The usage `to` bound for a date input's `YYYY-MM-DD` day: its last local microsecond, in UTC. The server compares
 * to the microsecond, so the audit bound's `.999` would drop a turn settled in the day's last millisecond. Counting
 * back from the next midnight keeps an hour that a clock change repeats at the end of the day.
 */
export const toUsageRangeEnd = (day: string): string => {
  const nextMidnight = toDate(day)
  nextMidnight.setDate(nextMidnight.getDate() + 1)
  // A day that starts at 01:00 because a clock change skipped its midnight would keep that hour here.
  nextMidnight.setHours(0, 0, 0, 0)
  return new Date(nextMidnight.getTime() - 1).toISOString().replace('Z', '999Z')
}
