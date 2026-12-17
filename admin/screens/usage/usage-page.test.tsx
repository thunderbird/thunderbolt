/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getClock } from '@/testing-library'
import type { UsageEvent, UsageLimitList, UsageMemberRow, UsageReport } from '@shared/admin-api'
import { orgPolicyDefaults } from '@shared/org-policies'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { useLocation } from 'react-router'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { createAdminTestHarness, flush, pickDate, type FakeReply, type FakeRequest } from '../../test-utils'
import { toUsageRangeEnd } from './usage-date-range'
import { UsagePage } from './usage-page'

const report: UsageReport = {
  totals: { turns: 3, inputTokens: 4500, outputTokens: 900, costNanoUsd: '2500000000' },
  previousCostNanoUsd: '2000000000',
  days: [
    {
      day: '2026-12-14',
      costNanoUsd: '1500000000',
      bySource: [
        { key: 'agent:a1', costNanoUsd: '1000000000' },
        { key: 'model:m1', costNanoUsd: '500000000' },
      ],
    },
    { day: '2026-12-15', costNanoUsd: '0', bySource: [] },
    { day: '2026-12-16', costNanoUsd: '1000000000', bySource: [{ key: 'agent:a1', costNanoUsd: '1000000000' }] },
  ],
  sources: [
    {
      key: 'agent:a1',
      kind: 'agent',
      name: 'Reviewer',
      turns: 2,
      inputTokens: 3000,
      outputTokens: 600,
      costNanoUsd: '2000000000',
    },
    {
      key: 'model:m1',
      kind: 'model',
      name: 'gpt-x',
      turns: 1,
      inputTokens: 1500,
      outputTokens: 300,
      costNanoUsd: '500000000',
    },
  ],
}

const memberRow = (index: number, overrides: Partial<UsageMemberRow> = {}): UsageMemberRow => ({
  member: { id: `u${index}`, name: `Member ${index}`, email: `m${index}@example.com` },
  turns: 2,
  inputTokens: 100,
  outputTokens: 50,
  costNanoUsd: `${(10 - index) * 100_000_000}`,
  monthToDateNanoUsd: '500000000',
  limit: { memberCents: null, group: null },
  ...overrides,
})

const engineering = { groupId: 'g1', name: 'Engineering', cents: 2000 }
const members = [
  memberRow(1, { limit: { memberCents: null, group: engineering } }),
  ...[2, 3, 4, 5, 6].map((index) => memberRow(index)),
]

const event: UsageEvent = {
  id: 'e1',
  createdAt: '2026-12-16T10:00:00.000Z',
  member: { id: 'u1', name: 'Member 1', email: 'm1@example.com' },
  source: { kind: 'agent', name: 'Reviewer' },
  inputTokens: 1200,
  outputTokens: 340,
  totalTokens: 1540,
  costNanoUsd: '9399500',
}

const limits: UsageLimitList = {
  limits: [
    {
      target: { kind: 'group', groupId: 'g1', name: 'Engineering', source: 'local' },
      monthlyLimitCents: 20000,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      target: { kind: 'member', userId: 'u2', name: 'Member 2', email: 'm2@example.com' },
      monthlyLimitCents: 15000,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ],
}

const failure: FakeReply = { status: 500, body: { code: 'INTERNAL' } }

type Replies = Partial<Record<'report' | 'members' | 'limits', (search: URLSearchParams) => FakeReply>>

const requestsTo = (requests: FakeRequest[], path: string) => requests.filter((request) => request.path === path)

const CurrentUrl = () => {
  const location = useLocation()
  return <output aria-label="url">{location.pathname + location.search}</output>
}

const currentUrl = () => new URL(screen.getByLabelText('url').textContent ?? '', 'http://app.test')

const renderPage = async (initialEntry = '/admin/usage', replies: Replies = {}) => {
  let policies = orgPolicyDefaults
  const harness = createAdminTestHarness(
    ({ path, search, method, body }) => {
      switch (path) {
        case 'admin/usage-report':
          return replies.report?.(search) ?? { body: report }
        case 'admin/usage-members': {
          const userId = search.get('userId')
          return (
            replies.members?.(search) ?? {
              body: { members: userId ? members.filter((row) => row.member.id === userId) : members },
            }
          )
        }
        case 'admin/usage-limits':
          return replies.limits?.(search) ?? { body: limits }
        case 'admin/usage-events':
          return { body: { events: [event], nextCursor: null } }
        case 'admin/policies':
          if (method === 'PATCH') {
            policies = { ...policies, ...(body as object) }
          }
          return { body: policies }
        default:
          return { status: 404, body: {} }
      }
    },
    { initialEntries: [initialEntry] },
  )
  render(
    <>
      <UsagePage />
      <CurrentUrl />
    </>,
    { wrapper: harness.wrapper },
  )
  await flush()
  return harness
}

const openPeriodMenu = () =>
  fireEvent.pointerDown(screen.getByRole('button', { name: /–/ }), { button: 0, ctrlKey: false })

const localStart = (year: number, month: number, day: number) => new Date(year, month, day).toISOString()

describe('UsagePage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(() => {
    getClock().setSystemTime(new Date(2026, 11, 16, 15, 30))
  })
  afterEach(() => {
    cleanup()
  })

  it('opens on the overview: totals with the change from the previous period, the chart and its legend', async () => {
    await renderPage()

    const totals = within(screen.getByRole('group', { name: 'Totals' }))
    expect(totals.getByText('$2.50')).toBeInTheDocument()
    expect(totals.getByText('Up 25% from the previous period')).toBeInTheDocument()
    expect(totals.getByText('3')).toBeInTheDocument()
    expect(totals.getByText('4,500')).toBeInTheDocument()
    const legend = within(screen.getByRole('list', { name: 'Sources' }))
    expect(legend.getByText('Reviewer').closest('li')).toHaveTextContent('$2.0080%')
    expect(legend.getByText('gpt-x').closest('li')).toHaveTextContent('$0.5020%')
    const days = within(screen.getByRole('table', { name: 'Daily cost' })).getAllByRole('row')
    expect(days).toHaveLength(4)
    expect(days[1]).toHaveTextContent('Dec 14, 2026$1.50')
  })

  it('says nothing about a change when the previous period cost nothing, and a fall when it cost more', async () => {
    await renderPage('/admin/usage', { report: () => ({ body: { ...report, previousCostNanoUsd: '0' } }) })
    expect(screen.queryByText(/previous period/)).toBeNull()
    cleanup()

    await renderPage('/admin/usage', { report: () => ({ body: { ...report, previousCostNanoUsd: '5000000000' } }) })
    expect(screen.getByText('Down 50% from the previous period')).toBeInTheDocument()
  })

  it('shows the five top members with month to date against their limit, and "View all members" opens the rest', async () => {
    await renderPage()

    const top = within(screen.getByRole('list', { name: 'Top members' })).getAllByRole('listitem')
    expect(top).toHaveLength(5)
    expect(top[0]).toHaveTextContent('Member 1')
    expect(top[0]).toHaveTextContent('$0.50 of $20.00')
    expect(top[0]).toHaveTextContent('$0.90')
    expect(top[1]).toHaveTextContent('No limit')
    expect(screen.queryByText('Member 6')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'View all members' }))
    await flush()

    expect(currentUrl().searchParams.get('tab')).toBe('members')
    expect(within(screen.getByRole('list', { name: 'Members' })).getAllByRole('listitem')).toHaveLength(6)
  })

  it('switches tabs and keeps the tab in the URL, leaving the overview out', async () => {
    await renderPage()

    fireEvent.click(screen.getByRole('radio', { name: 'Limits' }))
    await flush()
    expect(currentUrl().searchParams.get('tab')).toBe('limits')
    expect(screen.getByRole('list', { name: 'Group limits' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Overview' }))
    await flush()
    expect(currentUrl().search).toBe('')
    expect(screen.getByRole('group', { name: 'Totals' })).toBeInTheDocument()
  })

  it('opens on the tab of the URL', async () => {
    await renderPage('/admin/usage?tab=settings')

    expect(screen.getByRole('radio', { name: 'Settings' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('switch', { name: 'Show usage to members' })).toBeInTheDocument()
  })

  it('sets the period from the menu into the URL and the reads, keeping the tab', async () => {
    const { requests } = await renderPage('/admin/usage?tab=members')
    expect(screen.getByRole('button', { name: /–/ })).toHaveTextContent('Nov 16, 2026 – Dec 16, 2026')

    openPeriodMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Month to date/ }))
    await flush()

    expect(currentUrl().searchParams.get('from')).toBe(localStart(2026, 11, 1))
    expect(currentUrl().searchParams.get('tab')).toBe('members')
    expect(requestsTo(requests, 'admin/usage-members').at(-1)?.search.get('from')).toBe(localStart(2026, 11, 1))
    expect(screen.getByRole('button', { name: /–/ })).toHaveTextContent('Dec 1, 2026 – Dec 16, 2026')

    openPeriodMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Past month/ }))
    await flush()

    expect(currentUrl().searchParams.get('from')).toBe(localStart(2026, 10, 1))
    expect(currentUrl().searchParams.get('to')).toBe(toUsageRangeEnd('2026-11-30'))
    expect(screen.queryByLabelText('From')).toBeNull()

    // A preset without a bound clears the one the previous period set.
    openPeriodMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Month to date/ }))
    await flush()

    expect(currentUrl().searchParams.get('from')).toBe(localStart(2026, 11, 1))
    expect(currentUrl().searchParams.get('to')).toBeNull()
    expect(currentUrl().searchParams.get('tab')).toBe('members')

    openPeriodMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Last 30 days/ }))
    await flush()

    expect(currentUrl().searchParams.get('from')).toBeNull()
    expect(currentUrl().searchParams.get('to')).toBeNull()
    expect(currentUrl().searchParams.get('tab')).toBe('members')
  })

  it('puts the period menu in the page body on phones, where the header cannot hold it', async () => {
    forceMobileViewport()
    try {
      await renderPage()
      const sections = screen.getByRole('radiogroup', { name: 'Usage sections' })
      expect(sections.parentElement).toContainElement(screen.getByRole('button', { name: /–/ }))
    } finally {
      restoreViewport()
    }
  })

  it('shows From and To for a custom range and sends a picked day', async () => {
    await renderPage()

    openPeriodMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Custom range…' }))
    await flush()
    pickDate('From', '2026-12-02')
    await flush()

    expect(currentUrl().searchParams.get('from')).toBe(localStart(2026, 11, 2))
    expect(screen.getByLabelText('From')).toHaveTextContent('Dec 2, 2026')
  })

  it('opens a member from the Members tab, with their limit, its source and a link to edit it', async () => {
    const { requests } = await renderPage('/admin/usage?tab=members&from=2026-12-01T00:00:00.000Z')

    fireEvent.click(screen.getByRole('link', { name: /Member 1/ }))
    await flush()

    expect(currentUrl().searchParams.get('userId')).toBe('u1')
    expect(currentUrl().searchParams.get('from')).toBe('2026-12-01T00:00:00.000Z')
    expect(requestsTo(requests, 'admin/usage-members').at(-1)?.search.get('userId')).toBe('u1')
    expect(screen.getByRole('heading', { name: 'Member 1' })).toBeInTheDocument()
    expect(screen.getByText(/\$20\.00 a month, set by the Engineering group\./)).toBeInTheDocument()
    expect(screen.getByText(/It resets on Jan 1, 2027\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Edit limit' })).toHaveAttribute('href', '/admin/members')
    expect(screen.getAllByRole('table').at(-1)).toHaveTextContent('Reviewer')
    expect(screen.getByText('Input: 1,200')).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'Overview' })).toBeNull()

    fireEvent.click(screen.getByRole('link', { name: 'Usage' }))
    await flush()
    expect(currentUrl().searchParams.get('tab')).toBe('members')
    expect(currentUrl().searchParams.has('userId')).toBe(false)
  })

  it("says a member's own limit is set on them and shows it reached", async () => {
    await renderPage('/admin/usage?userId=u1', {
      members: () => ({
        body: {
          members: [
            memberRow(1, { monthToDateNanoUsd: '15000000000', limit: { memberCents: 1500, group: engineering } }),
          ],
        },
      }),
    })

    expect(screen.getByText(/\$15\.00 a month, set on this member\./)).toBeInTheDocument()
    expect(screen.getByText('Limit reached')).toBeInTheDocument()
  })

  it("shows the member detail's error and tries again", async () => {
    let failing = true
    await renderPage('/admin/usage?userId=u1', {
      members: () => (failing ? failure : { body: { members: [memberRow(1)] } }),
    })

    expect(screen.queryByRole('heading', { name: 'Member 1' })).toBeNull()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await flush()
    expect(screen.getByRole('heading', { name: 'Member 1' })).toBeInTheDocument()
  })

  it('links each limit to the panel that edits it', async () => {
    await renderPage('/admin/usage?tab=limits')

    const group = within(screen.getByRole('list', { name: 'Group limits' })).getByRole('listitem')
    expect(group).toHaveTextContent('Engineering')
    expect(group).toHaveTextContent('$200.00 a month')
    expect(within(group).getByRole('link', { name: 'Edit the limit of Engineering' })).toHaveAttribute(
      'href',
      '/admin/groups',
    )
    const member = within(screen.getByRole('list', { name: 'Member limits' })).getByRole('listitem')
    expect(member).toHaveTextContent('$150.00 a month')
    expect(within(member).getByRole('link', { name: 'Edit the limit of Member 2' })).toHaveAttribute(
      'href',
      '/admin/members',
    )
  })

  it('names a member without a name by their email, once', async () => {
    const nameless: UsageLimitList = {
      limits: [
        {
          target: { kind: 'member', userId: 'u3', name: '', email: 'm3@example.com' },
          monthlyLimitCents: 15000,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    }
    await renderPage('/admin/usage?tab=limits', { limits: () => ({ body: nameless }) })

    const member = within(await screen.findByRole('list', { name: 'Member limits' })).getByRole('listitem')
    expect(within(member).getAllByText('m3@example.com')).toHaveLength(1)
  })

  it('shows an empty state with no limits', async () => {
    await renderPage('/admin/usage?tab=limits', { limits: () => ({ body: { limits: [] } }) })

    expect(screen.getByText('No limits yet')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Group limits' })).toBeNull()
  })

  it('turns member visibility on with one policy change', async () => {
    const { requests } = await renderPage('/admin/usage?tab=settings')

    const toggle = screen.getByRole('switch', { name: 'Show usage to members' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await flush()

    expect(requests.filter((request) => request.method === 'PATCH')).toMatchObject([
      { path: 'admin/policies', body: { member_usage_visible: true } },
    ])
    expect(screen.getByRole('switch', { name: 'Show usage to members' })).toBeChecked()
  })

  it('says when no member used anything in the period', async () => {
    await renderPage('/admin/usage', { members: () => ({ body: { members: [] } }) })
    expect(screen.getByText('No member used an agent or model in this period.')).toBeInTheDocument()
    cleanup()

    await renderPage('/admin/usage?tab=members', { members: () => ({ body: { members: [] } }) })
    expect(screen.getByText('No usage in this period')).toBeInTheDocument()
  })

  it('lets the report try again on its own, with the top members still showing', async () => {
    let failing = true
    await renderPage('/admin/usage', { report: () => (failing ? failure : { body: report }) })

    expect(screen.queryByRole('group', { name: 'Totals' })).toBeNull()
    expect(within(screen.getByRole('list', { name: 'Top members' })).getAllByRole('listitem')).toHaveLength(5)
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await flush()

    expect(within(screen.getByRole('group', { name: 'Totals' })).getByText('$2.50')).toBeInTheDocument()
  })
})
