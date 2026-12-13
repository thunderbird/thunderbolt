/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { useThunderboltAgentPanelState } from './use-thunderbolt-agent-panel-state'

const skill = (slug: string, enabled: boolean) => ({ id: slug, name: slug, enabled })

const backend = (request: FakeRequest) => {
  if (request.path === 'admin/org-skills') {
    return { body: { items: [skill('a', true), skill('b', false), skill('c', true)] } }
  }
  return { body: { items: [] } }
}

describe('useThunderboltAgentPanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('counts only what members receive: enabled skills', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(() => useThunderboltAgentPanelState(), { wrapper: harness.wrapper })
    expect(result.current).toEqual({ skillCount: undefined })
    await flush()

    expect(result.current).toEqual({ skillCount: 2 })
  })
})
