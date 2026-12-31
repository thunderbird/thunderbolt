/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { getFormatters } from '@/i18n/format'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createRecordingClient } from '@/test-utils/http-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { act, cleanup, render as renderComponent, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { ReactElement } from 'react'
import type { MemberUsage } from '@shared/usage-limits'
import { hasActiveUsageLimit, MemberUsageSummary } from './member-usage-summary'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
afterEach(cleanup)

const render = (element: ReactElement) => {
  const { client, requests } = createRecordingClient(() => JSON.stringify({ status: 'available' }))
  const authClient = createMockAuthClient({ session: { user: { id: 'member', email: 'member@example.test' } } })
  return { ...renderComponent(element, { wrapper: createTestProvider({ authClient, httpClient: client }) }), requests }
}

const formatters = getFormatters('en')

const usageOf = (overrides: Partial<MemberUsage> = {}): MemberUsage => ({
  fiveHour: 0.84,
  sevenDay: 0.41,
  month: 0.62,
  resetsAt: '2027-01-01T00:00:00.000Z',
  ...overrides,
})

const indicator = (name: string) => screen.getByRole('progressbar', { name }).firstElementChild

describe('MemberUsageSummary', () => {
  it('shows the share of each limit as a percent, never an amount, and when they free up', () => {
    const { container } = render(<MemberUsageSummary usage={usageOf()} />)

    expect(screen.getByText('Your usage')).toBeInTheDocument()
    expect(screen.getByText('Last 5 hours')).toBeInTheDocument()
    expect(screen.getByText('84%')).toBeInTheDocument()
    expect(screen.getByText('Last 7 days')).toBeInTheDocument()
    expect(screen.getByText('41%')).toBeInTheDocument()
    expect(screen.getByText('This month')).toBeInTheDocument()
    expect(screen.getByText('62%')).toBeInTheDocument()
    expect(container).not.toHaveTextContent('$')
    expect(screen.getAllByRole('progressbar')).toHaveLength(3)
    expect(screen.getByText(/The 5-hour and 7-day limits free up as older use ages out\./)).toBeInTheDocument()
    expect(
      screen.getByText(new RegExp(`The monthly limit resets on ${formatters.date('2027-01-01')}\\.`)),
    ).toBeInTheDocument()
  })

  it('shows only the limits that apply, and names only those in the hint', () => {
    render(<MemberUsageSummary usage={usageOf({ fiveHour: null, month: null })} />)

    expect(screen.queryByText('Last 5 hours')).toBeNull()
    expect(screen.queryByText('This month')).toBeNull()
    expect(screen.getByRole('progressbar', { name: '7-day limit used' })).toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    expect(screen.getByText(/The 7-day limit frees up as older use ages out\./)).toBeInTheDocument()
    expect(screen.queryByText(/monthly limit resets/)).toBeNull()
  })

  it('keeps both rolling limits at 0% once the member spent too little to move them', () => {
    render(<MemberUsageSummary usage={usageOf({ fiveHour: 0, sevenDay: 0, month: null })} />)

    expect(screen.getByRole('progressbar', { name: '5-hour limit used' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: '7-day limit used' })).toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')).toHaveLength(2)
  })

  it('names the UTC reset day from a time zone west of UTC', () => {
    const originalTimeZone = process.env.TZ
    process.env.TZ = 'America/Los_Angeles'
    try {
      render(<MemberUsageSummary usage={usageOf()} />)
      expect(screen.getByText(new RegExp(`resets on ${formatters.date('2027-01-01')}`))).toBeInTheDocument()
      expect(screen.queryByText(/Dec/)).toBeNull()
    } finally {
      process.env.TZ = originalTimeZone ?? 'UTC'
    }
  })

  it('turns a bar to a warning from 80% of its limit', () => {
    render(<MemberUsageSummary usage={usageOf()} />)

    expect(indicator('5-hour limit used')).toHaveClass('bg-warning')
    expect(indicator('7-day limit used')).not.toHaveClass('bg-warning')
    expect(screen.queryByText('Limit reached')).toBeNull()
    expect(screen.getByText('84%')).toHaveClass('font-medium', 'text-warning')
  })

  it('only checks eligibility at 100% and offers one action across exhausted windows', async () => {
    const { requests, rerender } = render(
      <MemberUsageSummary usage={usageOf({ fiveHour: 0.7999, sevenDay: 0.8, month: 0.9999 })} />,
    )
    await act(async () => getClock().tickAsync(50))
    expect(indicator('5-hour limit used')).not.toHaveClass('bg-warning')
    expect(indicator('7-day limit used')).toHaveClass('bg-warning')
    expect(indicator('Monthly limit used')).toHaveClass('bg-warning')
    expect(requests).not.toContain('org/usage-request')
    expect(screen.queryByText('Ask for more')).toBeNull()

    rerender(<MemberUsageSummary usage={usageOf({ fiveHour: null, sevenDay: 1, month: 1 })} />)
    await act(async () => getClock().tickAsync(50))
    expect(screen.getByRole('button', { name: 'Ask for more' })).toBeInTheDocument()
  })

  it('says a limit is reached at 100% and keeps its bar full', () => {
    render(<MemberUsageSummary usage={usageOf({ fiveHour: 1.03 })} />)

    expect(screen.getByText('Limit reached')).toBeInTheDocument()
    expect(indicator('5-hour limit used')).toHaveClass('bg-destructive')
    expect(screen.getByRole('progressbar', { name: '5-hour limit used' })).toHaveAttribute('aria-valuenow', '100')
    expect(indicator('Monthly limit used')).not.toHaveClass('bg-destructive')
  })
})

describe('hasActiveUsageLimit', () => {
  it('is false only when no limit applies', () => {
    expect(hasActiveUsageLimit(usageOf({ fiveHour: null, sevenDay: null, month: null }))).toBe(false)
    expect(hasActiveUsageLimit(usageOf({ fiveHour: null, sevenDay: null }))).toBe(true)
    expect(hasActiveUsageLimit(usageOf({ fiveHour: 0, sevenDay: 0, month: null }))).toBe(true)
  })
})
