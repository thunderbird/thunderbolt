/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageReport } from '@shared/admin-api'

/** One color per source, in cost order; sources past the palette share the last one. */
const sourceColors = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5', 'bg-muted-foreground/40']

/** A source's color by its rank in the report. */
const colorOf = (rank: number) => sourceColors[Math.min(rank, sourceColors.length - 1)]

/**
 * The most days that still get a 1px gap between bars. A quarter's 91 gaps leave room for bars on a 400px screen;
 * a year's 365 gaps alone are wider than the card, so longer periods draw bars with no gap.
 */
const maxGappedDays = 92

// Bar heights are proportions, so a float is precise enough; money itself stays a string.
const share = (part: string, whole: number) => (whole > 0 ? Number(part) / whole : 0)

/**
 * The report's cost per day as bars stacked by source, with a legend of each source's share. Screen readers get the
 * same numbers as a table instead of the bars.
 */
export const DailyCostChart = ({ report }: { report: UsageReport }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const rank = new Map(report.sources.map((source, index) => [source.key, index]))
  const highest = Math.max(0, ...report.days.map((day) => Number(day.costNanoUsd)))
  const total = Number(report.totals.costNanoUsd)

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div aria-hidden className={cn('flex h-32 items-end', report.days.length <= maxGappedDays && 'gap-px')}>
        {report.days.map((day) => {
          const date = formatters.date(day.day)
          const cost = formatters.nanoUsd(day.costNanoUsd)
          return (
            <div
              key={day.day}
              title={t`${date}: ${cost}`}
              className="flex min-w-0 flex-1 flex-col-reverse overflow-hidden rounded-t-sm bg-muted"
              style={{ height: `${Math.max(share(day.costNanoUsd, highest) * 100, 1)}%` }}
            >
              {day.bySource.map((part) => (
                <div
                  key={part.key}
                  className={colorOf(rank.get(part.key) ?? sourceColors.length)}
                  style={{ height: `${share(part.costNanoUsd, Number(day.costNanoUsd)) * 100}%` }}
                />
              ))}
            </div>
          )
        })}
      </div>
      <table className="sr-only">
        <caption>
          <Trans>Daily cost</Trans>
        </caption>
        <thead>
          <tr>
            <th scope="col">
              <Trans>Day</Trans>
            </th>
            <th scope="col">
              <Trans>Cost</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {report.days.map((day) => (
            <tr key={day.day}>
              <td>{formatters.date(day.day)}</td>
              <td>{formatters.nanoUsd(day.costNanoUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {report.sources.length > 0 && (
        <ul aria-label={t`Sources`} className="flex flex-col gap-1.5 text-[length:var(--font-size-sm)]">
          {report.sources.map((source, index) => (
            <li key={source.key} className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', colorOf(index))} />
              <span className="min-w-0 flex-1 truncate">{source.name}</span>
              <span className="shrink-0 tabular-nums">{formatters.nanoUsd(source.costNanoUsd)}</span>
              <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">
                {formatters.percent(share(source.costNanoUsd, total))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
