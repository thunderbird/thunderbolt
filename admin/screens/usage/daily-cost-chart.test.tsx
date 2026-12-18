/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import type { UsageReport } from '@shared/admin-api'
import { getFormatters } from '@/i18n/format'
import { DailyCostChart, costAxis } from './daily-cost-chart'

/** A report of `count` consecutive UTC days from 2026-01-01, each costing one cent. */
const reportOf = (count: number): UsageReport => ({
  totals: { turns: count, inputTokens: 0, outputTokens: 0, costNanoUsd: String(count * 10_000_000) },
  previousCostNanoUsd: '0',
  days: Array.from({ length: count }, (_, index) => ({
    day: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
    costNanoUsd: '10000000',
    bySource: [{ key: 'model:a', costNanoUsd: '10000000' }],
  })),
  sources: [],
})

/** The row of day bars: each bar carries its day and cost as a hover title. */
const barsOf = (container: HTMLElement) => container.querySelector('[title]')?.parentElement as HTMLElement

/** The bar of each day, in order. */
const dayBarsOf = (container: HTMLElement) => [...barsOf(container).children] as HTMLElement[]

/** The axes, which screen readers skip for the table. */
const axesOf = (container: HTMLElement) => container.querySelector('[aria-hidden="true"]') as HTMLElement

/** The cost axis's gridline labels, top to bottom. */
const gridlineLabelsOf = (container: HTMLElement) =>
  [...(axesOf(container).firstElementChild as HTMLElement).children].map((label) => label.textContent)

const formatters = getFormatters('en')

/** A report whose days cost the given nano-dollars, with no source breakdown. */
const reportWithCosts = (costs: string[]): UsageReport => ({
  ...reportOf(costs.length),
  days: costs.map((costNanoUsd, index) => ({
    day: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
    costNanoUsd,
    bySource: [],
  })),
})

describe('costAxis', () => {
  it('picks a round step that reaches the highest day in at most five steps', () => {
    expect(costAxis(1_500_000_000n)).toEqual({ step: 500_000_000n, steps: 3 })
    expect(costAxis(21_000_000_000n)).toEqual({ step: 5_000_000_000n, steps: 5 })
    expect(costAxis(9_000_000_000n)).toEqual({ step: 2_000_000_000n, steps: 5 })
  })

  it('scales to the highest day below a cent', () => {
    expect(costAxis(10_000_000n)).toEqual({ step: 2_000_000n, steps: 5 })
    expect(costAxis(10_000n)).toEqual({ step: 2_000n, steps: 5 })
    expect(costAxis(1n)).toEqual({ step: 1n, steps: 1 })
  })

  it('keeps exact round steps for values a double cannot hold', () => {
    expect(costAxis(10n ** 21n)).toEqual({ step: 2n * 10n ** 20n, steps: 5 })
    expect(costAxis(10n ** 30n + 1n).step).toBe(5n * 10n ** 29n)
  })

  it('gives an empty report a one-cent axis', () => {
    expect(costAxis(0n)).toEqual({ step: 10_000_000n, steps: 1 })
  })
})

describe('DailyCostChart', () => {
  afterEach(() => {
    cleanup()
  })

  it('labels the cost axis from zero to the top step and the dates at the ends and middle', () => {
    const { container } = render(<DailyCostChart report={reportOf(31)} />)
    const axes = axesOf(container)
    const labels = gridlineLabelsOf(container)
    // One cent split into steps of a fifth of a cent, each printed to the tenth of a cent.
    expect(labels).toEqual(
      ['10000000', '8000000', '6000000', '4000000', '2000000', '0'].map((nanoUsd) =>
        formatters.nanoUsdFixed(nanoUsd, 3),
      ),
    )
    for (const day of ['2026-01-01', '2026-01-16', '2026-01-31']) {
      expect(within(axes).getByText(formatters.monthDay(day))).toBeInTheDocument()
    }
    expect(within(axes).queryByText(formatters.monthDay('2026-01-02'))).toBeNull()
  })

  it('labels a whole-dollar axis without cents', () => {
    const report = reportOf(2)
    report.days[0] = { ...report.days[0], costNanoUsd: '21000000000', bySource: [] }
    const { container } = render(<DailyCostChart report={report} />)
    const labels = gridlineLabelsOf(container)
    expect(labels[0]).toBe(formatters.centsUsd(2500))
    expect(labels.at(-1)).toBe(formatters.centsUsd(0))
  })

  it('labels the top of an axis reaching a trillion dollars with the full amount', () => {
    const { container } = render(<DailyCostChart report={reportWithCosts(['1000000000000000000000'])} />)
    expect(gridlineLabelsOf(container)[0]).toBe(formatters.centsUsd(100_000_000_000_000))
  })

  it('draws sub-cent days in proportion and labels the axis below a cent', () => {
    const { container } = render(<DailyCostChart report={reportWithCosts(['1000', '10000', '0'])} />)
    const [small, large, none] = dayBarsOf(container).map((bar) => parseFloat(bar.style.height))
    expect(large).toBeCloseTo(100)
    expect(small).toBeCloseTo(10)
    expect(none).toBe(0)
    const labels = gridlineLabelsOf(container)
    expect(labels[0]).toBe(formatters.nanoUsdFixed('10000', 6))
    expect(labels[4]).toBe(formatters.nanoUsdFixed('2000', 6))
  })

  it('gives every gridline of a small axis a label of its own', () => {
    // From a nano-dollar to a dollar, including highest days whose steps print the same at four decimals.
    const highestDays = ['1', '7', '999', '30000', '100000', '150000', '220000', '250000', '9999999', '700000000']
    for (const highest of highestDays) {
      const { container, unmount } = render(<DailyCostChart report={reportWithCosts([highest])} />)
      const labels = gridlineLabelsOf(container)
      expect(labels.length).toBeGreaterThan(1)
      expect(new Set(labels).size).toBe(labels.length)
      unmount()
    }
  })

  it('keeps a day that costs something visible next to a day that costs far more', () => {
    const { container } = render(<DailyCostChart report={reportWithCosts(['1', '1000000000000'])} />)
    const [tiny, huge] = dayBarsOf(container)
    expect(parseFloat(tiny.style.height)).toBeLessThan(parseFloat(huge.style.height))
    expect(parseFloat(tiny.style.minHeight)).toBeGreaterThan(0)
  })

  it('draws a day without cost at no height', () => {
    const { container } = render(<DailyCostChart report={reportWithCosts(['0', '5000000'])} />)
    const [free] = dayBarsOf(container)
    expect(parseFloat(free.style.height)).toBe(0)
    expect(free.style.minHeight).toBe('')
  })

  it('names the year on the date axis when the period crosses into a new one', () => {
    const report = reportOf(2)
    report.days[0] = { ...report.days[0], day: '2025-12-31' }
    const { container } = render(<DailyCostChart report={report} />)
    const axes = axesOf(container)
    expect(within(axes).getByText(formatters.date('2025-12-31'))).toBeInTheDocument()
    expect(within(axes).getByText(formatters.date('2026-01-02'))).toBeInTheDocument()
  })

  it('draws one bar per day of a month', () => {
    const { container } = render(<DailyCostChart report={reportOf(31)} />)
    expect(barsOf(container).children).toHaveLength(31)
  })

  it('draws a year and still lists every day', () => {
    const { container } = render(<DailyCostChart report={reportOf(366)} />)
    expect(barsOf(container).children).toHaveLength(366)
    const table = screen.getByRole('table', { name: 'Daily cost' })
    expect(within(table).getAllByRole('row')).toHaveLength(367)
  })
})
