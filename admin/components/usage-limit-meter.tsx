/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { CircleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { Progress } from '@/components/ui/progress'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import { usageLimitPercent, usageLimitRatio, usageLimitWarningRatio } from '@shared/usage-limits'

/** The limit a meter measures: a rolling window, or the UTC month. */
type UsageLimitPeriod = 'fiveHour' | 'sevenDay' | 'month' | 'countedMonth'

type UsageLimitMeterProps = {
  /** Spend in the period, in nano-dollars. */
  spentNanoUsd: string
  /** The effective limit in cents, or null when none applies. */
  limitCents: number | null
  /** Names the period beside the amounts; without it the meter is the month's, unlabelled. */
  period?: UsageLimitPeriod
  className?: string
}

type MeterLineProps = { title?: ReactNode; amount: ReactNode; status: ReactNode; className?: string }

/** The amount and its status, spread apart; with a title they sit together on the right of it. */
const MeterLine = ({ title, amount, status, className }: MeterLineProps) => (
  <div className={cn('flex flex-wrap items-center justify-between gap-2', className)}>
    {title ? (
      <>
        <span>{title}</span>
        <span className="flex flex-wrap items-center gap-2">
          {amount}
          {status}
        </span>
      </>
    ) : (
      <>
        {amount}
        {status}
      </>
    )}
  </div>
)

/** Spend against the limit: "$92.40 of $200", a bar, and the share or "Limit reached". */
export const UsageLimitMeter = ({ spentNanoUsd, limitCents, period, className }: UsageLimitMeterProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const labels = {
    fiveHour: { title: t`Last 5 hours`, bar: t`5-hour limit used` },
    sevenDay: { title: t`Last 7 days`, bar: t`7-day limit used` },
    countedMonth: { title: t`Counted toward monthly limit`, bar: t`Monthly limit used` },
    month: { title: t`This month`, bar: t`Monthly limit used` },
  }
  const title = period && labels[period].title
  const spent = formatters.nanoUsd(spentNanoUsd)
  const ratio = usageLimitRatio(spentNanoUsd, limitCents)
  if (limitCents === null || ratio === null) {
    return (
      <MeterLine
        title={title}
        amount={<span className="tabular-nums">{spent}</span>}
        status={
          <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>No limit</Trans>
          </span>
        }
        className={className}
      />
    )
  }

  const limit = formatters.centsUsd(limitCents)
  const reached = ratio >= 1
  const warning = !reached && ratio >= usageLimitWarningRatio
  const percent = usageLimitPercent(ratio)
  const share = formatters.percent(percent / 100)
  const amount = (
    <span className={cn('whitespace-nowrap tabular-nums', reached && 'font-semibold')}>
      <Trans>
        {spent} of {limit}
      </Trans>
    </span>
  )
  const status = reached ? (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-[length:var(--font-size-sm)] font-medium text-destructive">
      <CircleAlert aria-hidden="true" className="size-[var(--icon-size-sm)] shrink-0" />
      <Trans>Limit reached</Trans>
    </span>
  ) : (
    <span
      className={cn(
        'text-[length:var(--font-size-sm)] tabular-nums',
        warning ? 'font-medium text-warning' : 'text-muted-foreground',
      )}
    >
      {share}
    </span>
  )
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <MeterLine title={title} amount={amount} status={status} />
      <Progress
        value={percent}
        label={labels[period ?? 'month'].bar}
        indicatorClassName={cn(reached && 'bg-destructive', warning && 'bg-warning')}
      />
    </div>
  )
}
