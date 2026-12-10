/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { teamModel } from '../org-models/org-model-fixtures'
import { useThunderboltAgentPanelState } from './use-thunderbolt-agent-panel-state'

const skill = (slug: string, enabled: boolean) => ({ id: slug, name: slug, enabled })
const server = (id: string, enabled: boolean) => ({ id, name: id, enabled })
const catalogModel = (slug: string, enabled: boolean, connectionEnabled: boolean | null) => ({
  slug,
  name: slug,
  enabled,
  connection: connectionEnabled === null ? null : { id: 'c', enabled: connectionEnabled },
})

const backend = (request: FakeRequest) => {
  if (request.path === 'admin/org-skills') {
    return { body: { items: [skill('a', true), skill('b', false), skill('c', true)] } }
  }
  if (request.path === 'admin/org-mcp-servers') {
    return { body: { items: [server('s1', true), server('s2', false)] } }
  }
  if (request.path === 'admin/org-models') {
    return {
      body: {
        items: [
          teamModel,
          { ...teamModel, id: 'm2', enabled: false },
          { ...teamModel, id: 'm3', connectionEnabled: false },
        ],
      },
    }
  }
  if (request.path === 'admin/catalog-models') {
    return {
      body: {
        items: [
          catalogModel('x', true, true),
          catalogModel('y', true, false),
          catalogModel('z', false, true),
          catalogModel('w', true, null),
        ],
      },
    }
  }
  return { body: { items: [] } }
}

describe('useThunderboltAgentPanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('counts only what members receive: enabled skills, servers, and models whose connection is on', async () => {
    const harness = createAdminTestHarness(backend)
    const { result } = renderHook(() => useThunderboltAgentPanelState(), { wrapper: harness.wrapper })
    expect(result.current).toEqual({ skillCount: undefined, mcpServerCount: undefined, modelCount: undefined })
    await flush()

    expect(result.current).toEqual({ skillCount: 2, mcpServerCount: 1, modelCount: 2 })
  })
})
