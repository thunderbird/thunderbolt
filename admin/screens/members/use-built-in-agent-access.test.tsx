/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { builtInAgent } from '@/defaults/agents'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { selectBuiltInAgentEnabled, useConfigStore } from '@/api/config-store'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { AgentAccessItem } from '../../components/agent-access-summary'
import { createAdminTestHarness, flush, type FakeReply } from '../../test-utils'
import { useWithBuiltInAgent, withBuiltInAgent } from './use-built-in-agent-access'

const pipeline: AgentAccessItem = {
  agent: { id: 'p1', name: 'Pipeline', origin: 'deployment' },
  sources: [{ kind: 'everyone' }],
}

const builtInItem = (name: string): AgentAccessItem => ({
  agent: { id: builtInAgent.id, name, origin: 'built-in' },
  sources: [{ kind: 'everyone' }],
})

describe('withBuiltInAgent', () => {
  it('leads the list with the built-in agent, open to everyone, when included', () => {
    expect(withBuiltInAgent([pipeline], { isIncluded: true, name: 'Acme' })).toEqual([builtInItem('Acme'), pipeline])
  })

  it('adds it to an empty list too', () => {
    expect(withBuiltInAgent([], { isIncluded: true, name: 'Acme' })).toEqual([builtInItem('Acme')])
  })

  it('leaves the list as it is when not included', () => {
    expect(withBuiltInAgent([pipeline], { isIncluded: false, name: 'Acme' })).toEqual([pipeline])
  })

  it('keeps a list that has not loaded undefined', () => {
    expect(withBuiltInAgent(undefined, { isIncluded: true, name: 'Acme' })).toBeUndefined()
  })
})

describe('useWithBuiltInAgent', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => useConfigStore.setState({ config: {} as never }))

  const renderWith = (policies: FakeReply, hasAccess: boolean) => {
    const harness = createAdminTestHarness(({ path }) => (path === 'admin/policies' ? policies : { status: 404 }))
    return renderHook(() => useWithBuiltInAgent([pipeline], hasAccess), { wrapper: harness.wrapper })
  }

  const builtInIds = (items: AgentAccessItem[] | undefined) =>
    items?.filter((item) => item.agent.origin === 'built-in').map((item) => item.agent.id)

  it('waits for the policies before answering', () => {
    const { result } = renderWith({ body: orgPolicyDefaults }, true)
    expect(result.current.items).toBeUndefined()
  })

  it('includes the built-in agent while the policy gives it to members', async () => {
    const { result } = renderWith({ body: { ...orgPolicyDefaults, builtin_agent_allowed: true } }, true)
    await flush()
    expect(builtInIds(result.current.items)).toEqual([builtInAgent.id])
  })

  it('leaves it out while the policy is off', async () => {
    const { result } = renderWith({ body: { ...orgPolicyDefaults, builtin_agent_allowed: false } }, true)
    await flush()
    expect(result.current.items).toEqual([pipeline])
  })

  it('leaves it out for someone without access', async () => {
    const { result } = renderWith({ body: { ...orgPolicyDefaults, builtin_agent_allowed: true } }, false)
    await flush()
    expect(result.current.items).toEqual([pipeline])
  })

  it('leaves it out while the deployment does not ship it, whatever the policy says', async () => {
    act(() => useConfigStore.setState({ config: { builtInAgentEnabled: false } as never }))
    expect(selectBuiltInAgentEnabled(useConfigStore.getState().config, false)).toBe(false)
    const { result } = renderWith({ body: { ...orgPolicyDefaults, builtin_agent_allowed: true } }, true)
    await flush()
    expect(result.current.items).toEqual([pipeline])
  })

  it('shows the list without it and surfaces the error when the policies fail to load', async () => {
    const { result } = renderWith({ status: 500, body: {} }, true)
    await flush()
    expect(result.current.items).toEqual([pipeline])
    expect(result.current.error).toBeInstanceOf(Error)
  })
})
