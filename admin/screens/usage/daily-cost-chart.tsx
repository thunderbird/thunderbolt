/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'
import type { UsageReport } from '@shared/admin-api'

/** One color per source, in cost order; sources past the palette share the last one. */
const sourceColors = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5', 'bg-muted-foreground/40']

/** A source's color class by its rank in the report, so other views of the same report match the chart. */
export const sourceColorOf = (rank: number) => sourceColors[Math.min(rank, sourceColors.length - 1)]

/**
 * The most days that still get a 1px gap between bars. A quarter's 91 gaps leave room for bars on a 400px screen;
 * a year's 365 gaps alone are wider than the card, so longer periods draw bars with no gap.
 */
const maxGappedDays = 92

const centNanoUsd = 10_000_000n
const dollarNanoUsd = 100n * centNanoUsd

/** The most gridline steps above zero; fewer when a round step covers the highest day sooner. */
const maxAxisSteps = 5n

/**
 * The cost axis for a highest day: a round step (1, 2 or 5 times a power of ten) and how many of them reach that
 * day. Money is BigInt so a step at any magnitude stays exact digits for the formatter. A report with no cost gets
 * a one-cent axis so the empty chart still has a scale. Bars are drawn against the top of the axis, so they line up
 * with the gridlines.
 */
export const costAxis = (highestNanoUsd: bigint) => {
  const raw = highestNanoUsd === 0n ? centNanoUsd : (highestNanoUsd + maxAxisSteps - 1n) / maxAxisSteps
  const magnitude = 10n ** BigInt(String(raw).length - 1)
  const step =
    [1n, 2n, 5n].map((multiple) => multiple * magnitude).find((candidate) => candidate >= raw) ?? 10n * magnitude
  return { step, steps: Math.max(1, Number((highestNanoUsd + step - 1n) / step)) }
}

/**
 * The decimals that print every gridline of a step exactly. Each gridline is a multiple of the step, so the step's
 * own decimals keep any two of them apart. A whole-dollar step needs none; a smaller one gets at least the cents.
 */
const axisDecimals = (step: bigint) => {
  if (step % dollarNanoUsd === 0n) {
    return 0
  }
  // The step is 1, 2 or 5 times a power of ten in nano-dollars, nine decimals below the dollar.
  const power = String(step).length - 1
  return Math.max(2, 9 - power)
}

/** A bar that costs something never draws thinner than this, so a tiny day stays visible next to a big one. */
const minVisibleBarHeight = '2px'

/** The first, middle and last day, without repeats, to label the date axis. */
const dateTicks = (days: UsageReport['days']) =>
  days.length === 0 ? [] : [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])].map((i) => days[i])

/** `part` as a fraction of `whole`, or 0 when there is no whole. A float is precise enough for a bar; money stays a string. */
const share = (part: string, whole: number | bigint) => (whole > 0 ? Number(part) / Number(whole) : 0)

/** A share as a CSS height. Fixed decimals, because a tiny share would print as "1e-10%", which CSS rejects. */
const heightOf = (part: string, whole: number | bigint) => `${(share(part, whole) * 100).toFixed(3)}%`

/**
 * The report's cost per day as bars stacked by source over a cost axis, with a legend of each source's share. Screen
 * readers get the same numbers as a table instead of the bars and axes.
 */
export const DailyCostChart = ({ report }: { report: UsageReport }) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const rank = new Map(report.sources.map((source, index) => [source.key, index]))
  const highest = report.days.reduce((max, day) => (BigInt(day.costNanoUsd) > max ? BigInt(day.costNanoUsd) : max), 0n)
  const total = Number(report.totals.costNanoUsd)
  const { step, steps } = costAxis(highest)
  const top = step * BigInt(steps)
  const gridlineDecimals = axisDecimals(step)
  const gridlines = Array.from({ length: steps + 1 }, (_, index) =>
    formatters.nanoUsdFixed(String(BigInt(steps - index) * step), gridlineDecimals),
  )
  const ticks = dateTicks(report.days)
  const spansYears = ticks.length > 0 && ticks[0].day.slice(0, 4) !== ticks[ticks.length - 1].day.slice(0, 4)
  const tickLabel = (day: string) => (spansYears ? formatters.date(day) : formatters.monthDay(day))

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div aria-hidden className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1.5">
        <div className="flex h-52 flex-col justify-between text-right text-[length:var(--font-size-sm)] tabular-nums text-muted-foreground">
          {gridlines.map((label, index) => (
            <span key={index} className="flex h-0 items-center justify-end">
              {label}
            </span>
          ))}
        </div>
        <div className="relative min-w-0">
          <div className="absolute inset-0 flex flex-col justify-between">
            {gridlines.map((_, index) => (
              <div key={index} className="border-t border-dashed border-border" />
            ))}
          </div>
          <div className={cn('relative flex h-52 items-end', report.days.length <= maxGappedDays && 'gap-px')}>
            {report.days.map((day) => {
              const date = formatters.date(day.day)
              const cost = formatters.nanoUsd(day.costNanoUsd)
              return (
                <div
                  key={day.day}
                  title={t`${date}: ${cost}`}
                  className="flex min-w-0 flex-1 flex-col-reverse overflow-hidden rounded-t-sm bg-muted"
                  style={{
                    height: heightOf(day.costNanoUsd, top),
                    minHeight: BigInt(day.costNanoUsd) > 0n ? minVisibleBarHeight : undefined,
                  }}
                >
                  {day.bySource.map((part) => (
                    <div
                      key={part.key}
                      className={sourceColorOf(rank.get(part.key) ?? sourceColors.length)}
                      style={{ height: heightOf(part.costNanoUsd, BigInt(day.costNanoUsd)) }}
                    />
                  ))}
                </div>
              )
            })}
          </div>
        </div>
        <div className="col-start-2 flex justify-between gap-2 text-[length:var(--font-size-sm)] text-muted-foreground">
          {ticks.map((day) => (
            <span key={day.day}>{tickLabel(day.day)}</span>
          ))}
        </div>
      </div>
      <table className="sr-only">
        {/* The table's sr-only clips only the table box, and a caption sits outside it. */}
        <caption className="sr-only">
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
        <ul aria-label={t`Sources`} className="flex flex-col gap-1.5 text-[length:var(--font-size-body)]">
          {report.sources.map((source, index) => (
            <li key={source.key} className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={cn('size-2.5 shrink-0 rounded-sm', sourceColorOf(index))} />
              <span className="min-w-0 flex-1 truncate">{source.name}</span>
              <span className="shrink-0 font-semibold tabular-nums">{formatters.nanoUsd(source.costNanoUsd)}</span>
              <span className="w-12 shrink-0 text-right text-[length:var(--font-size-sm)] tabular-nums text-muted-foreground">
                {formatters.percent(share(source.costNanoUsd, total))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
