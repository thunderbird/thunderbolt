/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { memberUsageQueryKey } from '@/org/use-member-usage'
import { getFormatters } from '@/i18n/format'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useUsageLimitControl } from './use-usage-limit-control'

const target = { kind: 'group', groupId: 'g1' } as const

describe('useUsageLimitControl', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('opens on the saved limit, or on the inherited choice without one', () => {
    const harness = createAdminTestHarness()
    const { result, rerender } = renderHook(({ ownCents }) => useUsageLimitControl({ target, ownCents }), {
      wrapper: harness.wrapper,
      initialProps: { ownCents: 15050 as number | null },
    })
    act(() => result.current.setOpen(true))
    expect(result.current).toMatchObject({
      open: true,
      mode: 'custom',
      text: getFormatters('en').centsAmount(15050),
      isInvalid: false,
    })

    act(() => result.current.setOpen(false))
    rerender({ ownCents: null })
    act(() => result.current.setOpen(true))
    expect(result.current).toMatchObject({ mode: 'inherit', text: '', isInvalid: false })
  })

  it('flags a custom amount that is not a valid limit, and only complains once something is typed', () => {
    const harness = createAdminTestHarness()
    const { result } = renderHook(() => useUsageLimitControl({ target, ownCents: null }), {
      wrapper: harness.wrapper,
    })
    act(() => result.current.setOpen(true))
    act(() => result.current.setMode('custom'))
    expect(result.current).toMatchObject({ isInvalid: true, showsAmountError: false })

    act(() => result.current.setText('0'))
    expect(result.current).toMatchObject({ isInvalid: true, showsAmountError: true })

    act(() => result.current.setText('25'))
    expect(result.current).toMatchObject({ isInvalid: false, showsAmountError: false })
  })

  it('saves in cents, closes, and refreshes every usage read', async () => {
    const harness = createAdminTestHarness(() => ({ status: 204 }))
    const invalidate = spyOn(harness.queryClient, 'invalidateQueries')
    const { result } = renderHook(() => useUsageLimitControl({ target, ownCents: null }), {
      wrapper: harness.wrapper,
    })
    act(() => result.current.setOpen(true))
    act(() => result.current.setMode('custom'))
    act(() => result.current.setText('12.5'))
    await act(async () => {
      result.current.save.mutate()
      await flush()
    })

    expect(harness.requests.find((request) => request.method === 'PUT')?.body).toEqual({
      target,
      monthlyLimitCents: 1250,
    })
    expect(result.current.open).toBe(false)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.usage.all })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminQueryKeys.auditEvents.all })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: memberUsageQueryKey })
  })
})
