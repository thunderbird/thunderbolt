/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useRollingFormState } from './use-rolling-form-state'

describe('useRollingFormState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  const settings = {
    anonymousFiveHourCents: null,
    anonymousSevenDayCents: Number.MAX_SAFE_INTEGER,
    registeredFiveHourCents: 1000,
    registeredSevenDayCents: null,
  }

  it('blocks an empty enabled field immediately but waits for typing or blur to flag it', () => {
    const { wrapper } = createAdminTestHarness()
    const { result } = renderHook(() => useRollingFormState(settings), { wrapper })
    const field = () => result.current.getField('anonymousFiveHourCents')
    expect(result.current.getField('anonymousSevenDayCents').text).toBe('90071992547409.91')
    act(() => result.current.getField('registeredFiveHourCents').edit({ enabled: false }))
    expect(result.current.canSave).toBe(true)
    act(() => field().edit({ enabled: true }))
    expect(result.current.canSave).toBe(false)
    expect(field().showError).toBe(false)
    act(() => field().edit({ text: '0' }))
    expect(field().showError).toBe(true)
    act(() => field().edit({ text: '' }))
    expect(field().showError).toBe(false)
    act(() => field().blur())
    expect(field().showError).toBe(true)
    act(() => result.current.cancel())
    expect(field().enabled).toBe(false)
    expect(result.current.canSave).toBe(false)
  })

  it('drops equivalent edits on blur and omits refreshed fields from the patch', async () => {
    const { wrapper, requests } = createAdminTestHarness(() => ({ body: settings }))
    const { result, rerender } = renderHook(useRollingFormState, { wrapper, initialProps: settings })
    const field = () => result.current.getField('registeredFiveHourCents')
    act(() => field().edit({ text: '10.00' }))
    expect(field().text).toBe('10.00')
    act(() => field().blur())
    rerender({ ...settings, registeredFiveHourCents: 1200 })
    expect(field().text).toBe('12')
    act(() => result.current.getField('anonymousSevenDayCents').edit({ enabled: false }))
    act(() => result.current.submit())
    await flush()
    expect(requests[0].body).toEqual({ anonymousSevenDayCents: null })
    expect(result.current.isSuccess).toBe(true)
  })
})
