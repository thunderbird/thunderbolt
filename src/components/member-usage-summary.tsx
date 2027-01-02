/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Progress } from '@/components/ui/progress'
import { UsageRequest } from '@/components/usage-request'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import { Trans, useLingui } from '@lingui/react/macro'
import { type MemberUsage, usageLimitPercent, usageLimitWarningRatio } from '@shared/usage-limits'

type MemberUsageSummaryProps = {
  usage: MemberUsage
}

/** Whether any limit applies to the member, so the summary has something to show. */
export const hasActiveUsageLimit = (usage: MemberUsage) =>
  usage.fiveHour !== null || usage.sevenDay !== null || usage.month !== null

/** How the rolling limits free up, naming only the ones that apply. */
const RollingHint = ({ fiveHour, sevenDay }: { fiveHour: boolean; sevenDay: boolean }) => {
  if (fiveHour && sevenDay) {
    return <Trans>The 5-hour and 7-day limits free up as older use ages out.</Trans>
  }
  if (fiveHour) {
    return <Trans>The 5-hour limit frees up as older use ages out.</Trans>
  }
  if (sevenDay) {
    return <Trans>The 7-day limit frees up as older use ages out.</Trans>
  }
  return null
}

/** One window's share used: its label, the whole percent or "Limit reached", and a bar. */
const UsageWindow = ({ label, barLabel, ratio }: { label: string; barLabel: string; ratio: number }) => {
  const formatters = useFormatters()
  const percent = usageLimitPercent(ratio)
  const reached = ratio >= 1
  const warning = !reached && ratio >= usageLimitWarningRatio
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span>{label}</span>
        {reached ? (
          <span className="font-medium text-destructive">
            <Trans>Limit reached</Trans>
          </span>
        ) : (
          <span className={cn('tabular-nums', warning ? 'font-medium text-warning' : 'text-muted-foreground')}>
            {formatters.percent(percent / 100)}
          </span>
        )}
      </div>
      <Progress
        value={percent}
        label={barLabel}
        indicatorClassName={cn(reached && 'bg-destructive', warning && 'bg-warning')}
      />
    </div>
  )
}

/** The share the member has used of each limit that applies, for the account menu. Members never see amounts. */
export const MemberUsageSummary = ({ usage }: MemberUsageSummaryProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  // The month is UTC: show its calendar date, not the local time of its first instant.
  const resetDate = formatters.date(usage.resetsAt.slice(0, 10))
  const windows = [
    { key: 'fiveHour', ratio: usage.fiveHour, label: t`Last 5 hours`, barLabel: t`5-hour limit used` },
    { key: 'sevenDay', ratio: usage.sevenDay, label: t`Last 7 days`, barLabel: t`7-day limit used` },
    { key: 'month', ratio: usage.month, label: t`This month`, barLabel: t`Monthly limit used` },
  ]

  return (
    <div className="flex flex-col gap-1.5 px-3 py-1">
      <p className="text-[length:var(--font-size-body)] font-medium">
        <Trans>Your usage</Trans>
      </p>
      {windows.map(
        ({ key, ratio, label, barLabel }) =>
          ratio !== null && <UsageWindow key={key} label={label} barLabel={barLabel} ratio={ratio} />,
      )}
      <p className="text-xs text-muted-foreground">
        <RollingHint fiveHour={usage.fiveHour !== null} sevenDay={usage.sevenDay !== null} />{' '}
        {usage.month !== null && <Trans>The monthly limit resets on {resetDate}.</Trans>}
      </p>
      <UsageRequest reached={windows.some(({ ratio }) => ratio !== null && ratio >= 1)} />
    </div>
  )
}
