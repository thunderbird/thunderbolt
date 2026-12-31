/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useResetUsageQuotaState } from './use-reset-usage-quota-state'

describe('useResetUsageQuotaState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('requires a fresh choice each time the organization dialog opens', async () => {
    const { wrapper, requests } = createAdminTestHarness(() => ({ status: 204 }))
    const { result } = renderHook(() => useResetUsageQuotaState('organization'), { wrapper })
    act(() => result.current.show())
    act(() => result.current.select('month'))
    act(() => result.current.cancel())
    act(() => result.current.show())
    expect(result.current.canConfirm).toBe(false)
    act(() => result.current.confirm())
    act(() => result.current.select('all'))
    act(() => result.current.confirm())
    await flush()
    expect(requests.map(({ body }) => body)).toEqual([{ target: { kind: 'organization' }, window: 'all' }])
    expect(result.current.open).toBe(false)
  })

  it('keeps a pending member reset open and prevents a second submission', async () => {
    const member = { id: 'u1', name: '', email: 'member@example.com' }
    const reply = Promise.withResolvers<{ status: number }>()
    const { wrapper, requests } = createAdminTestHarness(() => reply.promise)
    const { result } = renderHook(() => useResetUsageQuotaState(member), { wrapper })
    act(() => result.current.show())
    act(() => result.current.select('7d'))
    act(() => result.current.confirm())
    await flush()
    act(() => result.current.cancel())
    act(() => result.current.confirm())
    expect(result.current).toMatchObject({ open: true, name: member.email, canConfirm: false })
    reply.resolve({ status: 204 })
    await flush()
    expect(requests.map(({ body }) => body)).toEqual([{ target: { kind: 'member', userId: 'u1' }, window: '7d' }])
    expect(result.current.open).toBe(false)
  })
})
