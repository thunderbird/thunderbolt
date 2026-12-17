/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Progress } from '@/components/ui/progress'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  centsToNanoUsd,
  type MemberUsage,
  usageLimitPercent,
  usageLimitRatio,
  usageLimitWarningRatio,
} from '@shared/usage-limits'

const topSourceCount = 3

type MemberUsageSummaryProps = {
  usage: MemberUsage
}

/** The member's spend this month for the account menu: against the limit when there is one, the top sources, the reset date. */
export const MemberUsageSummary = ({ usage }: MemberUsageSummaryProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const spent = formatters.nanoUsd(usage.monthToDateNanoUsd)
  const limit = usage.limitCents === null ? null : formatters.nanoUsd(centsToNanoUsd(usage.limitCents).toString())
  const ratio = usageLimitRatio(usage.monthToDateNanoUsd, usage.limitCents)
  const reached = ratio !== null && ratio >= 1
  const warning = ratio !== null && !reached && ratio >= usageLimitWarningRatio
  // The month is UTC: show its calendar date, not the local time of its first instant.
  const resetDate = formatters.date(usage.resetsAt.slice(0, 10))

  return (
    <div className="flex flex-col gap-1.5 px-3 py-1">
      <p className="text-[length:var(--font-size-body)] font-medium">
        <Trans>Your usage this month</Trans>
      </p>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="tabular-nums">
          {limit === null ? (
            spent
          ) : (
            <Trans>
              {spent} of {limit}
            </Trans>
          )}
        </span>
        {reached && (
          <span className="font-medium text-destructive">
            <Trans>Limit reached</Trans>
          </span>
        )}
      </div>
      {limit !== null && (
        <Progress
          value={usageLimitPercent(ratio ?? 0)}
          label={t`Monthly limit used`}
          indicatorClassName={cn(reached && 'bg-destructive', warning && 'bg-warning')}
        />
      )}
      {usage.bySource.slice(0, topSourceCount).map((source) => (
        <div key={source.name} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate">{source.name}</span>
          <span className="shrink-0 tabular-nums">{formatters.nanoUsd(source.costNanoUsd)}</span>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        <Trans>Resets on {resetDate}</Trans>
      </p>
    </div>
  )
}
