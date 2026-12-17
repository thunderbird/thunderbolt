/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { useFormatters } from '@/i18n/use-formatters'
import type { UsageReport } from '@shared/admin-api'
import { formatUsageCost } from './usage-cost'

/** The change from `previous` to `current` nano-dollars as a fraction, or null when there was nothing before. */
export const usageCostChange = (current: string, previous: string): number | null => {
  const before = BigInt(previous)
  return before === 0n ? null : Number(((BigInt(current) - before) * 10_000n) / before) / 10_000
}

const Total = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-w-0 flex-col gap-1 rounded-xl border border-border px-4 py-3">
    <dt className="text-[length:var(--font-size-sm)] text-muted-foreground">{label}</dt>
    <dd className="break-words text-xl font-semibold">{children}</dd>
  </div>
)

/** How the cost moved against the window just before. */
const CostChange = ({ report }: { report: UsageReport }) => {
  const formatters = useFormatters()
  const ratio = usageCostChange(report.totals.costNanoUsd, report.previousCostNanoUsd)
  if (ratio === null) {
    return null
  }
  const change = formatters.percent(Math.abs(ratio))
  return (
    <span className="block text-[length:var(--font-size-xs)] font-normal text-muted-foreground">
      {ratio > 0 ? (
        <Trans>Up {change} from the previous period</Trans>
      ) : ratio < 0 ? (
        <Trans>Down {change} from the previous period</Trans>
      ) : (
        <Trans>Same as the previous period</Trans>
      )}
    </span>
  )
}

/** Cost (and its change), turns and tokens of a report; skeletons while it loads. */
export const UsageTotals = ({ report }: { report: UsageReport | undefined }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const loading = <Skeleton className="h-6 w-16" />
  const totals = report?.totals

  return (
    <dl role="group" aria-label={t`Totals`} className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-4">
      <Total label={t`Cost`}>
        {report && totals ? (
          <>
            {formatUsageCost(formatters, totals.costNanoUsd)}
            <CostChange report={report} />
          </>
        ) : (
          loading
        )}
      </Total>
      <Total label={t`Turns`}>{totals ? formatters.number(totals.turns) : loading}</Total>
      <Total label={t`Input tokens`}>{totals ? formatters.number(totals.inputTokens) : loading}</Total>
      <Total label={t`Output tokens`}>{totals ? formatters.number(totals.outputTokens) : loading}</Total>
    </dl>
  )
}
