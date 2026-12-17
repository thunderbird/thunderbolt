/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Progress } from '@/components/ui/progress'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import { centsToNanoUsd, usageLimitPercent, usageLimitRatio, usageLimitWarningRatio } from '@shared/usage-limits'
import { StatusBadge } from './status-badge'

type UsageLimitMeterProps = {
  /** Spend this UTC month, in nano-dollars. */
  monthToDateNanoUsd: string
  /** The effective limit in cents, or null when none applies. */
  limitCents: number | null
  className?: string
}

/** Month-to-date spend against the limit: "$92.40 of $200", a bar, and the share or "Limit reached". */
export const UsageLimitMeter = ({ monthToDateNanoUsd, limitCents, className }: UsageLimitMeterProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const spent = formatters.nanoUsd(monthToDateNanoUsd)
  const ratio = usageLimitRatio(monthToDateNanoUsd, limitCents)
  if (limitCents === null || ratio === null) {
    return (
      <div className={cn('flex items-center justify-between gap-2', className)}>
        <span className="tabular-nums">{spent}</span>
        <span className="text-[length:var(--font-size-xs)] text-muted-foreground">
          <Trans>No limit</Trans>
        </span>
      </div>
    )
  }

  const limit = formatters.nanoUsd(centsToNanoUsd(limitCents).toString())
  const reached = ratio >= 1
  const warning = !reached && ratio >= usageLimitWarningRatio
  const percent = usageLimitPercent(ratio)
  const share = formatters.percent(percent / 100)
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="tabular-nums">
          <Trans>
            {spent} of {limit}
          </Trans>
        </span>
        {reached ? (
          <StatusBadge tone="danger">
            <Trans>Limit reached</Trans>
          </StatusBadge>
        ) : (
          <span
            className={cn(
              'text-[length:var(--font-size-xs)] tabular-nums',
              warning ? 'text-warning' : 'text-muted-foreground',
            )}
          >
            {share}
          </span>
        )}
      </div>
      <Progress
        value={percent}
        label={t`Monthly limit used`}
        indicatorClassName={cn(reached && 'bg-destructive', warning && 'bg-warning')}
      />
    </div>
  )
}
