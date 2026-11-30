/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush } from '../../test-utils'
import { agentBackend, makeOrgAgent } from './agent-fixtures'
import { useAgentsPageState } from './use-agents-page-state'

const agents = [
  makeOrgAgent(),
  makeOrgAgent({ id: 'agent-2', name: 'Writer', description: 'Drafts release notes', grants: [] }),
]

describe('useAgentsPageState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('searches agents by name and description', async () => {
    const harness = createAdminTestHarness(agentBackend({ agents }))
    const { result } = renderHook(() => useAgentsPageState(), { wrapper: harness.wrapper })
    await flush()
    expect(result.current.matches.map((agent) => agent.id)).toEqual(['agent-1', 'agent-2'])

    act(() => result.current.setSearch('release'))
    expect(result.current.matches.map((agent) => agent.id)).toEqual(['agent-2'])
    act(() => result.current.setSearch('CODER'))
    expect(result.current.matches.map((agent) => agent.id)).toEqual(['agent-1'])
  })

  it('finds the open agent and names the one being removed', async () => {
    const harness = createAdminTestHarness(agentBackend({ agents }))
    const { result } = renderHook(() => useAgentsPageState(), { wrapper: harness.wrapper })
    await flush()
    act(() => result.current.page.select('agent-2'))
    act(() => result.current.page.patch({ removeId: 'agent-1' }))
    expect(result.current.selected?.name).toBe('Writer')
    expect(result.current.removingName).toBe('Coder')
  })

  it('removes an agent and refreshes the agent and grant reads', async () => {
    const harness = createAdminTestHarness(agentBackend({ agents }))
    const { result } = renderHook(() => useAgentsPageState(), { wrapper: harness.wrapper })
    await flush()
    harness.queryClient.setQueryData(adminQueryKeys.orgGrants.forLocalGroup('g1'), [])

    await act(() => result.current.remove('agent-1'))
    expect(harness.requests.filter((request) => request.method === 'DELETE').map((request) => request.path)).toEqual([
      'admin/org-agents/agent-1',
    ])
    expect(harness.queryClient.getQueryState(adminQueryKeys.orgGrants.forLocalGroup('g1'))?.isInvalidated).toBe(true)
  })
})
