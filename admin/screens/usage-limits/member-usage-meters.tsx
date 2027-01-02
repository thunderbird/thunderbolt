/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageMemberRow } from '@shared/admin-api'
import { UsageLimitMeter } from '../../components/usage-limit-meter'
import { monthlyMeter } from './usage-limit-rules'

/** A member's spend against each limit that applies, shortest window first; the month shows even without a limit. */
export const MemberUsageMeters = ({ row }: { row: UsageMemberRow }) => {
  const meter = monthlyMeter(row)
  const showTotal = meter.spentNanoUsd !== row.monthToDateNanoUsd
  const formatters = useFormatters()
  return (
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
      {showTotal && (
        <div className="flex flex-wrap justify-between gap-2">
          <span>
            <Trans>This month</Trans>
          </span>
          <span className="tabular-nums">{formatters.nanoUsd(row.monthToDateNanoUsd)}</span>
        </div>
      )}
      <UsageLimitMeter period={showTotal ? 'countedMonth' : 'month'} {...meter} />
    </div>
  )
}
