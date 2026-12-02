/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { useCursorList } from '../../api/use-cursor-list'
import { useAdminApi } from '../../api/use-admin-api'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { linkReview } from './link-review-fixtures'
import { usePendingLinkReviewCount } from './use-pending-link-review-count'

const page = (count: number, nextCursor: string | null = null): FakeReply => ({
  body: { reviews: Array.from({ length: count }, () => linkReview()), nextCursor },
})

/** The link reviews answer `reply`; the invitations held for review are `held` many. */
const respondWith =
  (reply: FakeReply, held = 0) =>
  ({ path }: FakeRequest): FakeReply =>
    path === 'admin/invitations'
      ? { body: { items: Array.from({ length: held }, () => ({})), nextCursor: null } }
      : reply

const renderCount = async (reply: FakeReply, held = 0) => {
  const harness = createAdminTestHarness(respondWith(reply, held))
  const { result } = renderHook(usePendingLinkReviewCount, { wrapper: harness.wrapper })
  return { result, harness }
}

describe('usePendingLinkReviewCount', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('is null until the queue answers, then counts the pending reviews', async () => {
    const { result, harness } = await renderCount(page(3))
    expect(result.current).toBeNull()
    await flush()

    expect(result.current).toBe(3)
    const reviews = harness.requests.find((request) => request.path === 'admin/link-reviews')!
    expect(reviews.search.get('status')).toBe('pending')
    expect(reviews.search.get('limit')).toBe('100')
  })

  it('adds the invitations held for review', async () => {
    const { result, harness } = await renderCount(page(2), 3)
    await flush()

    expect(result.current).toBe(5)
    const held = harness.requests.find((request) => request.path === 'admin/invitations')!
    expect(held.search.get('status')).toBe('in_review')
  })

  it('is 0 for an empty queue, which hides the badge', async () => {
    const { result } = await renderCount(page(0))
    await flush()
    expect(result.current).toBe(0)
  })

  it('is 100 for a full page, which the badge shows as 99+', async () => {
    const { result } = await renderCount(page(100, 'more'))
    await flush()
    expect(result.current).toBe(100)
  })

  it('stays null when the queue fails', async () => {
    const { result } = await renderCount({ status: 500, body: {} })
    await flush()
    expect(result.current).toBeNull()
  })

  it("doesn't share a cache entry with the queue's paged list", async () => {
    const harness = createAdminTestHarness(respondWith(page(2)))
    const { result } = renderHook(
      () => {
        const api = useAdminApi()
        const query = { status: 'pending' as const }
        const queue = useCursorList({
          queryKey: adminQueryKeys.linkReviews.list(query),
          fetchPage: (cursor) => api.linkReviews.list({ ...query, cursor }),
        })
        return { badge: usePendingLinkReviewCount(), queue: queue.items.length }
      },
      { wrapper: harness.wrapper },
    )
    await flush()

    expect(result.current).toEqual({ badge: 2, queue: 2 })
    const keys = harness.queryClient
      .getQueryCache()
      .findAll({ queryKey: adminQueryKeys.linkReviews.all })
      .map((query) => query.queryKey)
    expect(keys).toHaveLength(2)
  })
})
