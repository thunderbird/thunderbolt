/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it, mock } from 'bun:test'
import type { Invitation, WaitlistRequest } from '@shared/admin-api'
import { linkReview } from './link-review-fixtures'
import { makeMember } from './member-fixtures'
import {
  chainSegments,
  invitationRows,
  memberRows,
  reviewRows,
  waitlistRows,
  withoutIds,
  type ListSegment,
} from './member-list-rows'

const invitation = (id: string): Invitation => ({
  id,
  email: `${id}@example.com`,
  name: null,
  groups: [],
  joined: null,
  heldReason: null,
  status: 'pending',
  expiresAt: '2026-12-01T00:00:00.000Z',
  idpOverride: false,
  invitedBy: null,
  createdAt: '2026-11-24T00:00:00.000Z',
})

const segment = (keys: string[], hasMore = false, isLoading = false): ListSegment => ({
  rows: memberRows(keys.map((userId) => makeMember({ userId }))),
  list: { isLoading, hasMore, isLoadingMore: false, loadMore: mock(() => {}) },
})

describe('chainSegments', () => {
  it('runs every segment in order when all are loaded, with nothing more to load', () => {
    const chain = chainSegments([segment(['a']), segment(['b', 'c']), segment([])])

    expect(chain.rows.map((row) => row.key)).toEqual(['a', 'b', 'c'])
    expect(chain.hasMore).toBe(false)
  })

  it('stops after the first segment with pages left, and loads more of that one', () => {
    const first = segment(['a'])
    const open = segment(['b'], true)
    const later = segment(['c'], true)
    const chain = chainSegments([first, open, later])

    expect(chain.rows.map((row) => row.key)).toEqual(['a', 'b'])
    expect(chain.hasMore).toBe(true)
    chain.loadMore()
    expect(open.list.loadMore).toHaveBeenCalledTimes(1)
    expect(later.list.loadMore).not.toHaveBeenCalled()
  })

  it('holds back the segments after one still loading its first page', () => {
    const chain = chainSegments([segment(['a']), segment([], false, true), segment(['c'])])

    expect(chain.rows.map((row) => row.key)).toEqual(['a'])
    expect(chain.hasMore).toBe(false)
  })

  it("reports the open segment's next page loading", () => {
    const open = {
      ...segment(['a'], true),
      list: { isLoading: false, hasMore: true, isLoadingMore: true, loadMore: () => {} },
    }
    expect(chainSegments([segment([]), open]).isLoadingMore).toBe(true)
  })
})

const waitlistRequest = (id: string): WaitlistRequest => ({
  id,
  email: `${id}@example.com`,
  status: 'pending',
  createdAt: '2026-11-24T00:00:00.000Z',
})

describe('waitlistRows', () => {
  it('keys each request by its waitlist selection id', () => {
    expect(waitlistRows([waitlistRequest('w1')]).map((row) => [row.kind, row.key])).toEqual([
      ['waitlist', 'waitlist:w1'],
    ])
  })

  it('chains last, after the members, and a dropped segment adds no rows', () => {
    const waitlist = { rows: waitlistRows([waitlistRequest('w1')]), list: segment([]).list }
    const dropped = { rows: [], list: segment([]).list }

    expect(chainSegments([segment(['a']), waitlist]).rows.map((row) => row.key)).toEqual(['a', 'waitlist:w1'])
    expect(chainSegments([segment(['a']), dropped]).rows.map((row) => row.key)).toEqual(['a'])
  })
})

describe('row keys', () => {
  it('are the selection ids, so the four kinds never collide', () => {
    const keys = [
      ...reviewRows([linkReview({ id: 'x' })]),
      ...invitationRows([invitation('x')]),
      ...memberRows([makeMember({ userId: 'x' })]),
      ...waitlistRows([waitlistRequest('x')]),
    ].map((row) => row.key)
    expect(keys).toEqual(['link:x', 'invite:x', 'x', 'waitlist:x'])
  })
})

describe('withoutIds', () => {
  it('drops the items any newer list also holds, keeping the order', () => {
    const items = [invitation('a'), invitation('b'), invitation('c')]
    expect(withoutIds(items, [invitation('b')], [invitation('c')]).map((item) => item.id)).toEqual(['a'])
    expect(withoutIds(items).map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })
})
