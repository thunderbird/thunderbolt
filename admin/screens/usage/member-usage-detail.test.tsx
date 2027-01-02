/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getClock } from '@/testing-library'
import type { UsageMemberRow, UsageReport } from '@shared/admin-api'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { MemberUsageDetail } from './member-usage-detail'

const reportWith = (turns: number): UsageReport => ({
  totals: { turns, inputTokens: 0, outputTokens: 0, costNanoUsd: '0' },
  previousCostNanoUsd: '0',
  days: [],
  sources: [],
})

const longGroupName = 'Platform infrastructure and site reliability engineering '.repeat(2).trim()

const memberRow = (limit: UsageMemberRow['limit']): UsageMemberRow => ({
  member: { id: 'u1', name: 'Member 1', email: 'm1@example.com' },
  turns: 0,
  inputTokens: 0,
  outputTokens: 0,
  costNanoUsd: '0',
  monthToDateNanoUsd: '0',
  limit,
  fiveHour: null,
  sevenDay: null,
})

const group = { groupId: 'g1', name: longGroupName, cents: 2000 }

type Options = { limit?: UsageMemberRow['limit']; turns?: () => number | Promise<number> }

const renderDetail = async ({ limit = { memberCents: null, group }, turns = () => 0 }: Options = {}) => {
  const harness = createAdminTestHarness(async ({ path }) => {
    switch (path) {
      case 'admin/usage-report':
        return { body: reportWith(await turns()) }
      case 'admin/usage-members':
        return { body: { members: [memberRow(limit)], nextCursor: null } }
      case 'admin/usage-events':
        return { body: { events: [], nextCursor: null } }
      default:
        return { status: 404, body: {} }
    }
  })
  render(<MemberUsageDetail filters={{}} userId="u1" />, { wrapper: harness.wrapper })
  await flush()
  return harness
}

const reportRequests = (requests: FakeRequest[]) => requests.filter((request) => request.path === 'admin/usage-report')

describe('MemberUsageDetail', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(() => {
    getClock().setSystemTime(new Date(2026, 11, 16, 15, 30))
  })
  afterEach(() => {
    cleanup()
  })

  it('keeps the reset dialog open on failure and clears the choice on cancel', async () => {
    const { requests } = await renderDetail()
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Reset quota' }))
    open()
    fireEvent.click(screen.getByRole('radio', { name: 'Last 7 days' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(requests.some((r) => r.method === 'POST')).toBe(false)
    open()
    expect(screen.getByRole('radio', { name: 'Last 7 days' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'Last 5 hours' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset quota' }))
    await flush()
    expect(requests.find((r) => r.method === 'POST')?.body).toEqual({
      target: { kind: 'member', userId: 'u1' },
      window: '5h',
    })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Last 5 hours' })).toBeChecked()
  })
  it('refreshes the report when the turns open, so the count matches the rows', async () => {
    let turns = 0
    const { requests } = await renderDetail({ turns: () => turns })
    expect(screen.getByText('Turns (0)')).toBeInTheDocument()
    expect(reportRequests(requests)).toHaveLength(1)

    turns = 1
    fireEvent.click(screen.getByText('Turns (0)'))
    await flush()

    expect(reportRequests(requests)).toHaveLength(2)
    expect(screen.getByText('Turns (1)')).toBeInTheDocument()
  })

  it('reads the report again when the turns open while its first read is still on its way', async () => {
    let releaseFirstRead = () => {}
    const firstRead = new Promise<number>((resolve) => {
      releaseFirstRead = () => resolve(0)
    })
    let reads = 0
    const { requests } = await renderDetail({
      turns: () => {
        reads += 1
        return reads === 1 ? firstRead : 1
      },
    })

    // The totals have a Turns figure of their own; this is the list's heading, still without its count.
    fireEvent.click(screen.getByText('Turns', { selector: 'summary span' }))
    await flush()
    releaseFirstRead()
    await flush()

    expect(reportRequests(requests)).toHaveLength(2)
    expect(screen.getByText('Turns (1)')).toBeInTheDocument()
  })

  it('does not refresh the report when the turns close', async () => {
    const { requests } = await renderDetail()
    const summary = screen.getByText('Turns (0)')

    fireEvent.click(summary)
    await flush()
    const afterOpen = reportRequests(requests).length
    fireEvent.click(summary)
    await flush()

    expect(reportRequests(requests)).toHaveLength(afterOpen)
  })

  it('names the group beside the member when the group sets their limit', async () => {
    await renderDetail()

    const badge = screen.getByTitle(longGroupName)
    expect(badge).toHaveTextContent(longGroupName)
    expect(screen.getByRole('heading', { name: 'Member 1' }).parentElement).toContainElement(badge)
  })

  it("leaves the group's name out when the member's own limit overrides it", async () => {
    await renderDetail({ limit: { memberCents: 1500, group } })

    expect(screen.getByRole('heading', { name: 'Member 1' })).toBeInTheDocument()
    expect(screen.queryByTitle(longGroupName)).toBeNull()
  })
})
