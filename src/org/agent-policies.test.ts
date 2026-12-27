/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'

import { useConfigStore } from '@/api/config-store'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { orgPoliciesTable } from '@/db/tables'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { orgPolicyDefaults } from '@shared/org-policies'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import {
  isBuiltInAgentIncluded,
  loadBuiltInAgentIncluded,
  useBuiltInAgentIncluded,
  usePersonalAgentsAllowed,
} from './agent-policies'

describe('agent policies', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })
  afterEach(() => {
    useConfigStore.setState({ config: {} })
  })

  it('includes the built-in agent only when the deployment ships it and the org allows it', () => {
    expect(isBuiltInAgentIncluded({}, orgPolicyDefaults)).toBe(true)
    expect(isBuiltInAgentIncluded({ builtInAgentEnabled: false }, orgPolicyDefaults)).toBe(false)
    expect(isBuiltInAgentIncluded({}, { ...orgPolicyDefaults, builtin_agent_allowed: false })).toBe(false)
  })

  it('reads the stored policy once outside React', async () => {
    expect(await loadBuiltInAgentIncluded(getDb())).toBe(true)
    await getDb().insert(orgPoliciesTable).values({ id: 'builtin_agent_allowed', value: 'false' })
    expect(await loadBuiltInAgentIncluded(getDb())).toBe(false)
  })

  it('reads the stored policies in the live hooks', async () => {
    await getDb()
      .insert(orgPoliciesTable)
      .values([
        { id: 'builtin_agent_allowed', value: 'false' },
        { id: 'personal_agents_allowed', value: 'false' },
      ])
    const { result } = renderHook(
      () => ({ builtIn: useBuiltInAgentIncluded(), personal: usePersonalAgentsAllowed() }),
      {
        wrapper: createTestProvider(),
      },
    )
    for (let attempt = 0; attempt < 20 && result.current.personal; attempt++) {
      await act(async () => {
        await getClock().runAllAsync()
      })
    }
    expect(result.current).toEqual({ builtIn: false, personal: false })
  })

  it("closes personal agents when the deployment does, whatever the org's policy", () => {
    useConfigStore.setState({ config: { allowCustomAgents: false } })
    const { result } = renderHook(() => usePersonalAgentsAllowed(), { wrapper: createTestProvider() })
    expect(result.current).toBe(false)
  })
})
