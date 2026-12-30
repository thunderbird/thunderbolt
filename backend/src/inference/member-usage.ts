/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import type { QueryableDatabase } from '@/db/client'
import type { MemberGroups } from '@/org/access'
import { type MemberUsage, nextMonthStartUtc, usageLimitRatio } from '@shared/usage-limits'
import {
  effectiveLimitCents,
  getInferenceQuotaLimits,
  hasRollingSpend,
  loadMemberUsageLimit,
  readInferenceSpend,
} from './usage-ledger'

/**
 * The share a member has used of each limit that applies to them, from the spend admission counts, so a limit shown
 * as reached is one that refuses the next turn. Members are signed in, so the registered rolling limits apply; they
 * stay null until the member spends on a managed model (see `hasRollingSpend`).
 */
export const getMemberUsage = async (database: QueryableDatabase, groups: MemberGroups): Promise<MemberUsage> => {
  const [spend, limit] = await Promise.all([
    readInferenceSpend(database, groups.userId),
    loadMemberUsageLimit(database, groups),
  ])
  const rolling = getInferenceQuotaLimits(getSettings(), false)
  const showRolling = hasRollingSpend(spend)
  return {
    fiveHour: showRolling ? usageLimitRatio(spend.fiveHourSpentNanoUsd, rolling.fiveHourCents) : null,
    sevenDay: showRolling ? usageLimitRatio(spend.sevenDaySpentNanoUsd, rolling.sevenDayCents) : null,
    month: usageLimitRatio(spend.monthSpentNanoUsd, effectiveLimitCents(limit)),
    resetsAt: nextMonthStartUtc(new Date()).toISOString(),
  }
}
