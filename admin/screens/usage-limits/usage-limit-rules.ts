/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { UsageMemberRow } from '@shared/admin-api'
import { effectiveMonthlyLimitCents, usageLimitMaxCents } from '@shared/usage-limits'

/**
 * A dollar amount typed by an admin as whole cents: digits with at most two decimals after one "." or ",", from
 * one cent to the highest limit. Null for anything else, so the form can refuse it. Three digits after a
 * separator ("1,234") are refused rather than guessed as decimals or thousands.
 */
export const parseDollarsToCents = (text: string, maximum = usageLimitMaxCents): number | null => {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(text.trim())
  if (!match) {
    return null
  }
  const cents = Number(match[1] + (match[2] ?? '').padEnd(2, '0'))
  return cents >= 1 && cents <= maximum ? cents : null
}

/** The highest limit among a member's groups, with the group that sets it; null when none has a limit. */
export const highestGroupLimit = (
  groups: readonly { id: string; name: string }[],
  groupCents: (groupId: string) => number | null,
): { groupId: string; name: string; cents: number } | null =>
  groups.reduce<{ groupId: string; name: string; cents: number } | null>((highest, group) => {
    const cents = groupCents(group.id)
    return cents !== null && (highest === null || cents > highest.cents)
      ? { groupId: group.id, name: group.name, cents }
      : highest
  }, null)

/** A member's effective limit in cents: their own, else their highest group's. */
export const memberLimitCents = (row: Pick<UsageMemberRow, 'limit'>): number | null =>
  effectiveMonthlyLimitCents(row.limit.memberCents, row.limit.group ? [row.limit.group.cents] : [])

/** For members without a monthly limit, show total spend even after a reset. */
export const monthlyMeter = (row: UsageMemberRow) => {
  const limitCents = memberLimitCents(row)
  return {
    limitCents,
    spentNanoUsd: limitCents === null ? row.monthToDateNanoUsd : (row.monthQuotaNanoUsd ?? row.monthToDateNanoUsd),
  }
}
