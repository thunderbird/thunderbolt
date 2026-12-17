/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { useThunderboltAgentPanelState } from './use-thunderbolt-agent-panel-state'

const skill = (slug: string, enabled: boolean) => ({ id: slug, name: slug, enabled })
const server = (id: string, enabled: boolean) => ({ id, name: id, enabled })
const backend = (request: FakeRequest) => {
  if (request.path === 'admin/org-skills') {
    return { body: { items: [skill('a', true), skill('b', false), skill('c', true)] } }
  }
  if (request.path === 'admin/org-mcp-servers') {
    return { body: { items: [server('s1', true), server('s2', false)] } }
  }
  return { body: { items: [] } }
}

describe('useThunderboltAgentPanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('counts only what members receive: enabled skills and servers', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(() => useThunderboltAgentPanelState(), { wrapper: harness.wrapper })
    expect(result.current).toEqual({ skillCount: undefined, mcpServerCount: undefined })
    await flush()

    expect(result.current).toEqual({ skillCount: 2, mcpServerCount: 1 })
  })
})
