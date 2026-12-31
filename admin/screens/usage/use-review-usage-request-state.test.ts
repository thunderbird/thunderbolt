/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useReviewUsageRequestState } from './use-review-usage-request-state'

describe('useReviewUsageRequestState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  const member = { id: 'u1', name: '', email: 'member@example.com' }
  const request = { id: 'req', member, window: 'month', createdAt: '2026-01-01T00:00:00Z' } as const

  it('checks raises against counted spend down to the last nano-dollar', async () => {
    const row = {
      member,
      monthToDateNanoUsd: '9000000000',
      monthQuotaNanoUsd: '2500000001',
      limit: { memberCents: 200, group: null },
    }
    const { wrapper, requests } = createAdminTestHarness(({ method }) =>
      method === 'POST' ? { status: 204 } : { body: { members: [row], nextCursor: null } },
    )
    const close = mock()
    const { result } = renderHook(() => useReviewUsageRequestState(request, close), { wrapper })
    await flush()
    expect(result.current.showAmount).toBe(true)
    act(() => result.current.setText('2.50'))
    expect(result.current.canApprove).toBe(false)
    act(() => result.current.setText('2.51'))
    expect(result.current.canApprove).toBe(true)
    act(() => result.current.approve())
    await flush()
    expect(requests.find(({ method }) => method === 'POST')?.body).toEqual({ action: 'raise', limitCents: 251 })
    expect(close).toHaveBeenCalledWith('Limit raised.')
  })

  it.each([
    { status: 404, code: 'USAGE_REQUEST_NOT_FOUND', closed: true },
    { status: 409, code: 'USAGE_REQUEST_RESOLVED', closed: true },
    { status: 409, code: 'USAGE_LIMIT_CHANGED', closed: false },
  ])('offers a reset even when off and handles $code', async ({ status, code, closed }) => {
    const { wrapper, requests } = createAdminTestHarness(({ method, path }) => {
      if (method === 'POST') {
        return { status, body: { code } }
      }
      return path === 'admin/usage-quotas'
        ? { body: { registeredSevenDayCents: null } }
        : { body: { members: [], nextCursor: null } }
    })
    const close = mock()
    const { result } = renderHook(() => useReviewUsageRequestState({ ...request, window: '7d' }, close), { wrapper })
    await flush()
    expect(result.current).toMatchObject({ off: true, showStatus: true, canApprove: true })
    act(() => result.current.approve())
    await flush()
    expect(requests.find(({ method }) => method === 'POST')?.body).toEqual({ action: 'reset' })
    if (closed) {
      expect(close).toHaveBeenCalledWith(expect.any(String))
    } else {
      expect(close).not.toHaveBeenCalled()
      expect(result.current.error).toMatchObject({ code })
    }
  })
})
