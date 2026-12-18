/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'

import { focusManager, onlineManager } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { useConfigStore } from '@/api/config-store'
import { getAllModels } from '@/dal'
import { resetTestDatabase, seedModelsPayload, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createMockHttpClient } from '@/test-utils/http-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { defaultModelId, defaultModels, defaultModelsVersion } from '@shared/defaults/models'
import { refreshConfigModels, useConfigSync } from './use-config-sync'

const modelsPayload = { version: defaultModelsVersion, defaultModelId, data: defaultModels, imageSupport: {} }
const memberSession = { user: { id: 'user-1', email: 'user@example.test', isAnonymous: false } }

/** Let the query's fetch start and settle. */
const settle = () => act(async () => {})

describe('refreshConfigModels', () => {
  const originalSettings = useLocalSettingsStore.getState()

  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  beforeEach(async () => {
    await resetTestDatabase()
    useLocalSettingsStore.setState({ cloudUrl: 'http://test-api.local', syncEnabled: false })
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  afterEach(() => {
    useLocalSettingsStore.setState(originalSettings)
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  it('applies the models a Local mode device gets once signed in', async () => {
    await refreshConfigModels(getDb(), createMockHttpClient({ defaults: { models: modelsPayload } }))

    expect((await getAllModels(getDb())).map(({ id }) => id).sort()).toEqual(defaultModels.map(({ id }) => id).sort())
  })

  it.each([
    ['settled', 'synced', true],
    ['still partial', 'timed_out', false],
  ] as const)('applies a newer lineup over existing rows only once sync has %s', async (_label, outcome, applied) => {
    await reconcileDefaults(getDb(), {
      models: { ...seedModelsPayload, version: defaultModelsVersion - 1, data: defaultModels.slice(0, 1) },
    })

    await refreshConfigModels(getDb(), createMockHttpClient({ defaults: { models: modelsPayload } }), {
      waitForSync: async () => outcome,
    })

    expect((await getAllModels(getDb())).length === defaultModels.length).toBe(applied)
  })

  it('leaves the models alone when the answer carries none', async () => {
    await refreshConfigModels(getDb(), createMockHttpClient({ builtInAgentEnabled: true }))

    expect(await getAllModels(getDb())).toEqual([])
  })

  it('leaves the models alone when a newer refresh replaced it', async () => {
    const controller = new AbortController()
    controller.abort()

    await refreshConfigModels(getDb(), createMockHttpClient({ defaults: { models: modelsPayload } }), {
      signal: controller.signal,
    })

    expect(await getAllModels(getDb())).toEqual([])
  })
})

describe('useConfigSync', () => {
  const originalCloudUrl = useLocalSettingsStore.getState().cloudUrl

  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  beforeEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: 'http://localhost:8000/v1' })
  })

  afterEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: originalCloudUrl })
    focusManager.setFocused(undefined)
    onlineManager.setOnline(true)
  })

  const createRefresh = (hold = false) => {
    const signals: AbortSignal[] = []
    const refresh = mock(async (_db: unknown, _http: unknown, options?: { signal?: AbortSignal }) => {
      signals.push(options!.signal!)
      if (hold) {
        await new Promise(() => {})
      }
    })
    return { refresh, signals }
  }

  it('does not fetch without a backend', async () => {
    useLocalSettingsStore.setState({ cloudUrl: '' })
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('waits for the session to resolve', async () => {
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: null, isPending: true }) }),
    })
    await settle()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('fetches for a signed-out caller too', async () => {
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: null }) }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('fetches on start and again when the window regains focus', async () => {
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('fetches again on reconnect', async () => {
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)

    act(() => {
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('fetches again every five minutes', async () => {
    const intervals: { tick: () => void; delay?: number }[] = []
    const realSetInterval = globalThis.setInterval
    const setIntervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void, delay?: number) => {
      intervals.push({ tick, delay })
      return realSetInterval(() => {}, 1_000_000)
    }) as unknown as typeof setInterval)
    const { refresh } = createRefresh()
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)

    const poll = intervals.find(({ delay }) => delay === 300_000)
    expect(poll).toBeDefined()
    act(() => poll!.tick())
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
    setIntervalSpy.mockRestore()
  })

  it('warns and keeps running when a refresh throws, then fetches on the next trigger', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const refresh = mock(async () => {
      throw new Error('boom')
    })
    renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient: createMockAuthClient({ session: memberSession }) }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('fetches again on sign-in and aborts the signed-out fetch', async () => {
    let currentSession: typeof memberSession | null = null
    const baseClient = createMockAuthClient({ session: null })
    const authClient = {
      ...baseClient,
      useSession: () => ({ ...baseClient.useSession(), data: currentSession }),
    } as typeof baseClient
    const { refresh, signals } = createRefresh(true)

    const { rerender } = renderHook(() => useConfigSync({ refresh }), {
      wrapper: createTestProvider({ authClient }),
    })
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)

    currentSession = memberSession
    rerender()
    await settle()
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
  })
})
