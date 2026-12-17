/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import type { UsageReport } from '@shared/admin-api'
import { DailyCostChart } from './daily-cost-chart'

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

const barsOf = (container: HTMLElement) => container.querySelector('[aria-hidden="true"]') as HTMLElement

describe('DailyCostChart', () => {
  afterEach(() => {
    cleanup()
  })

  it('keeps a gap between the bars of a month', () => {
    const { container } = render(<DailyCostChart report={reportOf(31)} />)
    expect(barsOf(container)).toHaveClass('gap-px')
    expect(barsOf(container).children).toHaveLength(31)
  })

  it('draws a year without gaps and still lists every day', () => {
    const { container } = render(<DailyCostChart report={reportOf(366)} />)
    expect(barsOf(container)).not.toHaveClass('gap-px')
    expect(barsOf(container).children).toHaveLength(366)
    const table = screen.getByRole('table', { name: 'Daily cost' })
    expect(within(table).getAllByRole('row')).toHaveLength(367)
  })
})
