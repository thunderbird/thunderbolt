/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { UsageEvent, UsageTotals } from '@shared/admin-api'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, pickDate, type FakeReply, type FakeRequest } from '../../test-utils'
import { UsagePage } from './usage-page'

const makeEvent = (overrides: Partial<UsageEvent> = {}): UsageEvent => ({
  id: crypto.randomUUID(),
  createdAt: '2026-11-17T10:00:00.000Z',
  member: { id: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' },
  source: { kind: 'agent', name: 'Reviewer' },
  inputTokens: 1200,
  outputTokens: 340,
  totalTokens: 1540,
  costNanoUsd: '9399500',
  ...overrides,
})

const totals: UsageTotals = { turns: 3, inputTokens: 4500, outputTokens: 900, costNanoUsd: '2500000000' }

const threeEvents = [
  makeEvent({ id: 'e1' }),
  makeEvent({ id: 'e2', source: { kind: 'model', name: 'gpt-x' }, costNanoUsd: '0' }),
  makeEvent({ id: 'e3', member: { id: 'u2', name: '', email: 'grace@example.com' }, costNanoUsd: '1500000000' }),
]

const members = [
  { userId: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' },
  { userId: 'u2', name: '', email: 'grace@example.com' },
]

const usageRequests = (requests: FakeRequest[], path = 'admin/usage-events') =>
  requests.filter((request) => request.path === path)

const failure: FakeReply = { status: 500, body: { code: 'INTERNAL' } }

type PageOptions = {
  initialEntries?: string[]
  /** The events reply for a request; the three events by default. */
  events?: (search: URLSearchParams) => FakeReply | Promise<FakeReply>
  /** The totals reply for a request; `totals` by default. */
  totals?: (search: URLSearchParams) => FakeReply | Promise<FakeReply>
}

const eventsOf = (events: UsageEvent[], nextCursor: string | null = null): FakeReply => ({
  body: { events, nextCursor },
})

const renderPage = async ({ initialEntries, events, totals: totalsReply }: PageOptions = {}) => {
  const harness = createAdminTestHarness(
    ({ path, search }) => {
      if (path === 'admin/usage-events') {
        return events ? events(search) : eventsOf(threeEvents)
      }
      if (path === 'admin/usage-totals') {
        return totalsReply ? totalsReply(search) : { body: totals }
      }
      if (path === 'admin/members') {
        const q = search.get('q') ?? ''
        return { body: { items: members.filter((member) => member.email.includes(q)), nextCursor: null } }
      }
      return path === 'admin/members/u1' ? { body: members[0] } : { status: 404, body: {} }
    },
    { initialEntries },
  )
  render(<UsagePage />, { wrapper: harness.wrapper })
  await flush()
  return harness
}

const pickMember = async (email: string) => {
  fireEvent.click(screen.getByRole('combobox', { name: 'Member' }))
  fireEvent.click(screen.getByRole('option', { name: email }))
  await flush()
}

describe('UsagePage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists the turns and shows the totals of the filter', async () => {
    await renderPage()

    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    const summary = within(screen.getByRole('group', { name: 'Totals' }))
    expect(summary.getByText('3')).toBeInTheDocument()
    expect(summary.getByText('4,500')).toBeInTheDocument()
    expect(summary.getByText('900')).toBeInTheDocument()
    expect(summary.getByText('$2.50')).toBeInTheDocument()
  })

  it('names the member, the source and its kind, the time and the tokens on a row', async () => {
    await renderPage()

    const [agent, model, unnamed] = screen.getAllByRole('listitem')
    expect(agent).toHaveTextContent('Reviewer')
    expect(agent).toHaveTextContent('Agent')
    expect(agent).toHaveTextContent('Ada Lovelace')
    expect(agent).toHaveTextContent('Input: 1,200')
    expect(agent).toHaveTextContent('Output: 340')
    expect(agent.querySelector('time')).toHaveAttribute('datetime', '2026-11-17T10:00:00.000Z')
    expect(model).toHaveTextContent('gpt-x')
    expect(model).toHaveTextContent('Model')
    expect(unnamed).toHaveTextContent('grace@example.com')
  })

  it('shows a zero cost as a dash and a small cost to four decimals', async () => {
    await renderPage()

    const [small, zero, whole] = screen.getAllByRole('listitem')
    expect(small).toHaveTextContent('$0.0094')
    expect(zero).toHaveTextContent('—')
    expect(zero).not.toHaveTextContent('$')
    expect(whole).toHaveTextContent('$1.50')
  })

  it('shows a cost below four decimals as a nonzero amount', async () => {
    await renderPage({ events: () => eventsOf([makeEvent({ costNanoUsd: '1000' })]) })

    expect(screen.getByRole('listitem')).toHaveTextContent('$0.000001')
  })

  it('opens with the filters of the URL and asks for them', async () => {
    const from = '2026-11-01T00:00:00.000Z'
    const { requests } = await renderPage({ initialEntries: [`/admin/usage?userId=u1&from=${from}`] })

    for (const path of ['admin/usage-events', 'admin/usage-totals']) {
      const [first] = usageRequests(requests, path)
      expect([first.search.get('userId'), first.search.get('from')]).toEqual(['u1', from])
    }
    expect(screen.getByRole('combobox', { name: 'Member' })).toHaveTextContent('Ada Lovelace')
    expect(screen.getByLabelText('From')).toHaveTextContent('Nov 1, 2026')
  })

  it('leaves a bound the server would refuse out of both reads', async () => {
    const { requests } = await renderPage({ initialEntries: ['/admin/usage?userId=u1&from=2026-11-01'] })

    for (const path of ['admin/usage-events', 'admin/usage-totals']) {
      const [first] = usageRequests(requests, path)
      expect([first.search.get('userId'), first.search.has('from')]).toEqual(['u1', false])
    }
  })

  it('picking a member refetches the list and the totals with their id', async () => {
    const { requests } = await renderPage()

    await pickMember('grace@example.com')

    for (const path of ['admin/usage-events', 'admin/usage-totals']) {
      expect(usageRequests(requests, path).at(-1)?.search.get('userId')).toBe('u2')
    }
  })

  it("shows no turn of the previous member while the next member's load, even with their totals in", async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const next = makeEvent({ id: 'next', source: { kind: 'model', name: 'next-model' } })
    await renderPage({
      initialEntries: ['/admin/usage?userId=u1'],
      events: async (search) => {
        if (search.get('userId') === 'u2') {
          await held
          return eventsOf([next])
        }
        return eventsOf(threeEvents)
      },
      totals: (search) => ({ body: search.get('userId') === 'u2' ? { ...totals, turns: 1 } : totals }),
    })
    expect(screen.getAllByRole('listitem')).toHaveLength(3)

    await pickMember('grace@example.com')

    expect(within(screen.getByRole('group', { name: 'Totals' })).getByText('1')).toBeInTheDocument()
    expect(screen.queryByText('Reviewer')).toBeNull()
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()

    release()
    await flush()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByRole('listitem')).toHaveTextContent('next-model')
  })

  it('sends a picked day as the start of that day, with an offset', async () => {
    const { requests } = await renderPage()

    pickDate('From', '2026-11-01')
    await flush()

    expect(usageRequests(requests).at(-1)?.search.get('from')).toBe(new Date('2026-11-01T00:00:00').toISOString())
  })

  it("sends a picked end day as its last microsecond on both reads, so the day's last turn is included", async () => {
    const { requests } = await renderPage()

    pickDate('To', '2026-11-17')
    await flush()

    const lastMillisecond = new Date(2026, 10, 17, 23, 59, 59, 999).toISOString()
    for (const path of ['admin/usage-events', 'admin/usage-totals']) {
      expect(usageRequests(requests, path).at(-1)?.search.get('to')).toBe(lastMillisecond.replace('Z', '999Z'))
    }
  })

  it('"Load more" appends the next page under the same filters and goes away on the last page', async () => {
    const second = makeEvent({ id: 'second', source: { kind: 'model', name: 'second-page' } })
    const { requests } = await renderPage({
      initialEntries: ['/admin/usage?userId=u1'],
      events: (search) => (search.get('cursor') === 'next-1' ? eventsOf([second]) : eventsOf(threeEvents, 'next-1')),
    })
    expect(screen.getAllByRole('listitem')).toHaveLength(3)

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await flush()

    const page = usageRequests(requests).at(-1)
    expect([page?.search.get('cursor'), page?.search.get('userId')]).toEqual(['next-1', 'u1'])
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(screen.getByText('second-page')).toBeInTheDocument()
    expect(screen.getAllByText('Reviewer')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('shows an empty state with no filter and a filter state with one', async () => {
    await renderPage({ events: () => eventsOf([]) })
    expect(screen.getByText('No usage yet')).toBeInTheDocument()
    cleanup()

    await renderPage({ events: () => eventsOf([]), initialEntries: ['/admin/usage?userId=u1'] })
    expect(screen.getByText('No matching usage.')).toBeInTheDocument()
    expect(screen.queryByText('No usage yet')).toBeNull()
  })

  it('shows the error state with a way to try again when the list fails', async () => {
    let failing = true
    const { requests } = await renderPage({ events: () => (failing ? failure : eventsOf(threeEvents)) })

    expect(screen.getByText("Couldn't load this list")).toBeInTheDocument()
    const before = usageRequests(requests).length
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await flush()

    expect(usageRequests(requests).length).toBeGreaterThan(before)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('lets the totals try again on their own, with the rows still showing', async () => {
    let failing = true
    const { requests } = await renderPage({ totals: () => (failing ? failure : { body: totals }) })

    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByRole('group', { name: 'Totals' })).toBeNull()
    const events = usageRequests(requests).length
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await flush()

    expect(within(screen.getByRole('group', { name: 'Totals' })).getByText('$2.50')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(usageRequests(requests).length).toBe(events)
  })
})
