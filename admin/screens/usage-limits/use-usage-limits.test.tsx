/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getClock } from '@/testing-library'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import type { FakeReply, FakeRequest } from '../../test-utils'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useUsageLimits } from './use-usage-limits'

const adaLimit = {
  target: { kind: 'member', userId: 'ada', name: 'Ada', email: 'ada@example.com' },
  monthlyLimitCents: 1200,
  updatedAt: '2026-12-01T00:00:00.000Z',
}

describe('useUsageLimits', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it("keeps a member's limit while a narrower run of members is still loading", async () => {
    let holdNarrowRun = false
    const respond = ({ search }: FakeRequest): FakeReply | Promise<FakeReply> => {
      if (search.get('kind') === 'group') {
        return { body: { limits: [], nextCursor: null } }
      }
      if (holdNarrowRun && search.get('userIds') === 'ada') {
        return new Promise<FakeReply>(() => {})
      }
      return { body: { limits: [adaLimit], nextCursor: null } }
    }
    const harness = createAdminTestHarness(respond)
    const { result, rerender } = renderHook(({ userIds }) => useUsageLimits(userIds), {
      wrapper: harness.wrapper,
      initialProps: { userIds: ['ada', 'bob'] },
    })
    await flush()
    expect(result.current.limits?.memberCents('ada')).toBe(1200)
    expect(result.current.limits?.memberCents('bob')).toBeNull()

    holdNarrowRun = true
    rerender({ userIds: ['ada'] })
    await flush()
    expect(result.current.limits?.memberCents('ada')).toBe(1200)
    expect(result.current.limits?.memberCents('carol')).toBeUndefined()
  })

  it('keeps a limit saved after a search over an older cached run that still holds none', async () => {
    let adaCents: number | null = null
    const respond = ({ search }: FakeRequest): FakeReply => {
      if (search.get('kind') === 'group') {
        return { body: { limits: [], nextCursor: null } }
      }
      const ids = (search.get('userIds') ?? '').split(',')
      const limits = ids.includes('ada') && adaCents !== null ? [{ ...adaLimit, monthlyLimitCents: adaCents }] : []
      return { body: { limits, nextCursor: null } }
    }
    const harness = createAdminTestHarness(respond)
    // The harness drops inactive queries at once; the app keeps them, which is what this exercises.
    harness.queryClient.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } })
    const { result, rerender } = renderHook(({ userIds }) => useUsageLimits(userIds), {
      wrapper: harness.wrapper,
      initialProps: { userIds: ['ada', 'bob'] },
    })
    await flush()
    expect(result.current.limits?.memberCents('ada')).toBeNull()

    rerender({ userIds: ['ada'] })
    await flush()
    // The save refetches the active narrow run and only marks the inactive wider one stale.
    adaCents = 5000
    getClock().tick(1000)
    await harness.queryClient.invalidateQueries({ queryKey: adminQueryKeys.usage.all })
    await flush()
    expect(result.current.limits?.memberCents('ada')).toBe(5000)

    rerender({ userIds: ['ada', 'bob'] })
    expect(result.current.limits?.memberCents('ada')).toBe(5000)
  })
})
