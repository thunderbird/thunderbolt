/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Minus, TrendingDown, TrendingUp } from 'lucide-react'
import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageReport } from '@shared/admin-api'
import { formatUsageCost } from './usage-cost'

/** The change from `previous` to `current` nano-dollars as a fraction, or null when there was nothing before. */
export const usageCostChange = (current: string, previous: string): number | null => {
  const before = BigInt(previous)
  return before === 0n ? null : Number(((BigInt(current) - before) * 10_000n) / before) / 10_000
}

/** `tiles` boxes each total on its own; `hero` sets them in a row inside a card that holds more, cost first. */
type UsageTotalsVariant = 'tiles' | 'hero'

const layouts = {
  tiles: {
    list: 'grid grid-cols-1 gap-3 sm:grid-cols-3 md:grid-cols-5',
    total: 'rounded-xl border border-border px-4 py-3',
    cost: 'sm:col-span-3 md:col-span-2 [&_dd]:text-3xl',
  },
  hero: {
    list: 'grid grid-cols-2 gap-4 md:flex md:items-end md:gap-10',
    total: '',
    cost: 'col-span-2 md:mr-auto [&_dd]:text-4xl [&_dd]:tracking-tight',
  },
} satisfies Record<UsageTotalsVariant, Record<'list' | 'total' | 'cost', string>>

const Total = ({ label, children, className }: { label: string; children: ReactNode; className?: string }) => (
  <div className={cn('flex min-w-0 flex-col gap-1', className)}>
    <dt className="text-[length:var(--font-size-sm)] text-muted-foreground">{label}</dt>
    <dd className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 break-words text-xl font-semibold">
      {children}
    </dd>
  </div>
)

/** How the cost moved against the window just before, as a pill beside the amount. */
const CostChange = ({ report }: { report: UsageReport }) => {
  const formatters = useFormatters()
  const ratio = usageCostChange(report.totals.costNanoUsd, report.previousCostNanoUsd)
  if (ratio === null) {
    return null
  }
  const change = formatters.percent(Math.abs(ratio))
  const Icon = ratio > 0 ? TrendingUp : ratio < 0 ? TrendingDown : Minus
  return (
    <span className="inline-flex items-center gap-1.5 rounded-lg bg-muted px-2 py-0.5 text-[length:var(--font-size-sm)] font-normal tracking-normal text-foreground">
      <Icon aria-hidden className="size-[var(--icon-size-sm)] shrink-0" />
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

type UsageTotalsProps = { report: UsageReport | undefined; variant?: UsageTotalsVariant }

/** Cost (and its change), turns and tokens of a report; skeletons while it loads. */
export const UsageTotals = ({ report, variant = 'tiles' }: UsageTotalsProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const loading = <Skeleton className="h-6 w-16" />
  const totals = report?.totals
  const layout = layouts[variant]

  return (
    <dl role="group" aria-label={t`Totals`} className={layout.list}>
      <Total label={t`Total cost`} className={cn(layout.total, layout.cost)}>
        {report && totals ? (
          <>
            {formatUsageCost(formatters, totals.costNanoUsd)}
            <CostChange report={report} />
          </>
        ) : (
          loading
        )}
      </Total>
      <Total label={t`Turns`} className={layout.total}>
        {totals ? formatters.number(totals.turns) : loading}
      </Total>
      <Total label={t`Input tokens`} className={layout.total}>
        {totals ? formatters.number(totals.inputTokens) : loading}
      </Total>
      <Total label={t`Output tokens`} className={layout.total}>
        {totals ? formatters.number(totals.outputTokens) : loading}
      </Total>
    </dl>
  )
}
