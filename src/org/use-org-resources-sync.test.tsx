/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { focusManager } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { useChatStore } from '@/chats/chat-store'
import type { Agent } from '@/types/acp'
import type { OrgResourcesSyncResult } from './org-resources-sync'
import { useOrgResourcesSync } from './use-org-resources-sync'

const memberSession = { user: { id: 'user-1', email: 'user@example.test', isAnonymous: false } }
const originalCloudUrl = useLocalSettingsStore.getState().cloudUrl

/** Let the query's fetch start and settle. */
const settle = () => act(async () => {})

/** A sync seam that records each run's signal and answers `stored`, or waits when asked to. */
const createSync = (hold = false, wireIdentityChangedAgents: Agent[] = []) => {
  const signals: AbortSignal[] = []
  const sync = mock((_db: unknown, _http: unknown, signal: AbortSignal) => {
    signals.push(signal)
    return hold
      ? new Promise<OrgResourcesSyncResult>(() => {})
      : Promise.resolve<OrgResourcesSyncResult>({ status: 'stored', wireIdentityChangedAgents })
  })
  return { sync, signals }
}

describe('useOrgResourcesSync', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: 'http://localhost:8000/v1' })
  })
  afterEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: originalCloudUrl })
    focusManager.setFocused(undefined)
  })

  it('does not fetch without a signed-in user', async () => {
    const { sync } = createSync()
    renderHook(() => useOrgResourcesSync({ sync }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: null }) }),
    })
    await settle()
    expect(sync).not.toHaveBeenCalled()
  })

  it('does not fetch without a backend', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    const { sync } = createSync()
    renderHook(() => useOrgResourcesSync({ sync }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(sync).not.toHaveBeenCalled()
  })

  it('fetches on start and again when the window regains focus', async () => {
    const { sync } = createSync()
    renderHook(() => useOrgResourcesSync({ sync }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(sync).toHaveBeenCalledTimes(1)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await settle()
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it("aborts the previous user's fetch when the user changes", async () => {
    const anonymousSession = { user: { id: 'anon-1', email: '', isAnonymous: true } }
    let currentSession: typeof anonymousSession | typeof memberSession = anonymousSession
    const baseClient = createMockAuthClient({ session: anonymousSession })
    const authClient = {
      ...baseClient,
      useSession: () => ({ ...baseClient.useSession(), data: currentSession }),
    } as typeof baseClient
    const { sync, signals } = createSync(true)

    const { rerender } = renderHook(() => useOrgResourcesSync({ sync }), {
      wrapper: createTestProvider({ authClient }),
    })
    await settle()
    expect(sync).toHaveBeenCalledTimes(1)

    currentSession = memberSession
    rerender()
    await settle()
    expect(sync).toHaveBeenCalledTimes(2)
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
  })

  it('applies each org agent whose wire identity changed to the open chats', async () => {
    const agent = { id: 'org-agent-1', name: 'Coder' } as Agent
    const apply = mock((_agent: Agent) => {})
    const original = useChatStore.getState().applyAgentWireIdentityChange
    useChatStore.setState({ applyAgentWireIdentityChange: apply })
    try {
      const { sync } = createSync(false, [agent])
      renderHook(() => useOrgResourcesSync({ sync }), {
        wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
      })
      await settle()
      expect(apply.mock.calls).toEqual([[agent]])
    } finally {
      useChatStore.setState({ applyAgentWireIdentityChange: original })
    }
  })
})
