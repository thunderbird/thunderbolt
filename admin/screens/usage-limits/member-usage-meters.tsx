/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { UsageMemberRow } from '@shared/admin-api'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { memberLimitCents } from './usage-limit-rules'

/** A member's spend against each limit that applies, shortest window first; the month shows even without a limit. */
export const MemberUsageMeters = ({ row }: { row: UsageMemberRow }) => (
  <div className="flex flex-col gap-3">
    {row.fiveHour && (
      <UsageLimitMeter
        period="fiveHour"
        spentNanoUsd={row.fiveHour.spentNanoUsd}
        limitCents={row.fiveHour.limitCents}
      />
    )}
    {row.sevenDay && (
      <UsageLimitMeter
        period="sevenDay"
        spentNanoUsd={row.sevenDay.spentNanoUsd}
        limitCents={row.sevenDay.limitCents}
      />
    )}
    <UsageLimitMeter period="month" spentNanoUsd={row.monthToDateNanoUsd} limitCents={memberLimitCents(row)} />
  </div>
)
