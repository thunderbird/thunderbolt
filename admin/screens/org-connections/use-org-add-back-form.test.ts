/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { RemovedOrgConnection } from '@shared/org-connections'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useOrgAddBackForm } from './use-org-add-back-form'

const removed: RemovedOrgConnection = {
  id: 'conn-1',
  provider: 'anthropic',
  name: 'Anthropic',
  url: 'https://api.anthropic.com/',
}

describe('useOrgAddBackForm', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it("sends the removed row's id with the typed key, then reports the restored id", async () => {
    const harness = createAdminTestHarness(() => ({ body: { id: 'conn-1' } }))
    const onSaved = mock((_id: string) => {})
    const { result } = renderHook(() => useOrgAddBackForm({ removed, onSaved, onDirty: () => {} }), {
      wrapper: harness.wrapper,
    })
    act(() => result.current.setApiKey(' sk-test-added-back-0123 '))
    act(() => result.current.submit())
    await flush()
    expect(harness.requests.filter((request) => request.method === 'POST')).toEqual([
      expect.objectContaining({
        path: 'admin/org-connections',
        body: {
          provider: 'anthropic',
          name: 'Anthropic',
          restoreId: 'conn-1',
          apiKey: 'sk-test-added-back-0123',
        },
      }),
    ])
    expect(onSaved).toHaveBeenCalledWith('conn-1')
  })

  it("shows the server's refusal and keeps the form open", async () => {
    const harness = createAdminTestHarness(() => ({ status: 422, body: { code: 'ORG_SECRET_REQUIRED' } }))
    const onSaved = mock((_id: string) => {})
    const { result } = renderHook(() => useOrgAddBackForm({ removed, onSaved, onDirty: () => {} }), {
      wrapper: harness.wrapper,
    })
    act(() => result.current.submit())
    await flush()
    expect(result.current.error).not.toBeNull()
    expect(onSaved).not.toHaveBeenCalled()
  })
})
