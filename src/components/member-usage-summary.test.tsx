/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { getFormatters } from '@/i18n/format'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { centsToNanoUsd, type MemberUsage } from '@shared/usage-limits'
import { MemberUsageSummary } from './member-usage-summary'

afterEach(cleanup)

const nano = (cents: number) => centsToNanoUsd(cents).toString()
const formatters = getFormatters('en')

const usageOf = (spentCents: number, limitCents: number | null): MemberUsage => ({
  monthToDateNanoUsd: nano(spentCents),
  turns: 4,
  limitCents,
  bySource: [
    { name: 'Research', costNanoUsd: nano(5000) },
    { name: 'Gpt', costNanoUsd: nano(3000) },
    { name: 'Writer', costNanoUsd: nano(1000) },
    { name: 'Hidden fourth', costNanoUsd: nano(10) },
  ],
  resetsAt: '2027-01-01T00:00:00.000Z',
})

const indicator = () => screen.getByRole('progressbar').firstElementChild

describe('MemberUsageSummary', () => {
  it('shows the cost against the limit, the top three sources and the reset date', () => {
    render(<MemberUsageSummary usage={usageOf(9240, 20000)} />)

    expect(screen.getByText('Your usage this month')).toBeInTheDocument()
    expect(
      screen.getByText(`${formatters.nanoUsd(nano(9240))} of ${formatters.nanoUsd(nano(20000))}`),
    ).toBeInTheDocument()
    expect(screen.getByText('Research')).toBeInTheDocument()
    expect(screen.getByText('Writer')).toBeInTheDocument()
    expect(screen.queryByText('Hidden fourth')).toBeNull()
    expect(screen.getByText(`Resets on ${formatters.date('2027-01-01')}`)).toBeInTheDocument()
    expect(screen.queryByText('Limit reached')).toBeNull()
    expect(indicator()).not.toHaveClass('bg-warning')
    expect(indicator()).not.toHaveClass('bg-destructive')
  })

  it('names the UTC reset day from a time zone west of UTC', () => {
    const originalTimeZone = process.env.TZ
    process.env.TZ = 'America/Los_Angeles'
    try {
      render(<MemberUsageSummary usage={usageOf(9240, 20000)} />)
      expect(screen.getByText(`Resets on ${formatters.date('2027-01-01')}`)).toBeInTheDocument()
      expect(screen.queryByText(/Dec/)).toBeNull()
    } finally {
      process.env.TZ = originalTimeZone ?? 'UTC'
    }
  })

  it('shows only the cost, without a bar, when there is no limit', () => {
    render(<MemberUsageSummary usage={usageOf(9240, null)} />)

    expect(screen.getByText(formatters.nanoUsd(nano(9240)))).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('turns the bar to a warning from 80% of the limit', () => {
    render(<MemberUsageSummary usage={usageOf(16000, 20000)} />)

    expect(indicator()).toHaveClass('bg-warning')
    expect(screen.queryByText('Limit reached')).toBeNull()
  })

  it('says the limit is reached at 100% and keeps the bar full', () => {
    render(<MemberUsageSummary usage={usageOf(25000, 20000)} />)

    expect(screen.getByText('Limit reached')).toBeInTheDocument()
    expect(indicator()).toHaveClass('bg-destructive')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  })
})
