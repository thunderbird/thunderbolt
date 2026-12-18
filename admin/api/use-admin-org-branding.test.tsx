/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getClock } from '@/testing-library'
import type { BrandingResponse } from '@shared/admin-api'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../test-utils'
import { useAdminOrgBranding } from './use-admin-org-branding'

const response = (fontStatus: BrandingResponse['fontStatus']): BrandingResponse => ({
  branding: { appName: 'Acme' },
  fontStatus,
})

const tick = (ms: number) =>
  act(async () => {
    await getClock().tickAsync(ms)
  })

describe('useAdminOrgBranding', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('reads again while a font downloads, refreshes the config when it finishes, then stops', async () => {
    let status: BrandingResponse['fontStatus'] = { Inter: 'pending' }
    const harness = createAdminTestHarness(() => ({ body: response(status) }))
    const invalidated: unknown[] = []
    const invalidate = harness.queryClient.invalidateQueries.bind(harness.queryClient)
    harness.queryClient.invalidateQueries = ((filters?: Parameters<typeof invalidate>[0]) => {
      invalidated.push(filters?.queryKey)
      return invalidate(filters)
    }) as typeof harness.queryClient.invalidateQueries
    const reads = () => harness.requests.filter((request) => request.method === 'GET').length

    renderHook(() => useAdminOrgBranding(), { wrapper: harness.wrapper })
    await tick(100)
    expect(reads()).toBe(1)

    await tick(5000)
    expect(reads()).toBe(2)
    expect(invalidated).not.toContainEqual(['config'])

    status = {}
    await tick(5000)
    expect(reads()).toBe(3)
    expect(invalidated).toContainEqual(['config'])

    await tick(20000)
    expect(reads()).toBe(3)
  })

  it('writes a save into the cache', async () => {
    const harness = createAdminTestHarness((request) => ({
      body: request.method === 'GET' ? response({}) : { branding: { appName: 'Globex' }, fontStatus: {} },
    }))
    const { result } = renderHook(() => useAdminOrgBranding(), { wrapper: harness.wrapper })
    await flush()
    const written: unknown[] = []
    const setQueryData = harness.queryClient.setQueryData.bind(harness.queryClient)
    harness.queryClient.setQueryData = ((key: unknown, data: unknown) => {
      written.push(data)
      return setQueryData(key as never, data as never)
    }) as typeof harness.queryClient.setQueryData
    await act(async () => {
      await result.current.update.mutateAsync(async () => ({ branding: { appName: 'Globex' }, logo: {} }))
    })
    expect(written).toEqual([{ branding: { appName: 'Globex' }, fontStatus: {} }])
  })
})
