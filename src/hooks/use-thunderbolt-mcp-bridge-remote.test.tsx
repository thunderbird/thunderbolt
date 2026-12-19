/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { ReactNode } from 'react'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createTestProvider } from '@/test-utils/test-provider'
import { useMcpRemoteStore } from '@/stores/mcp-remote-store'
import { getClock } from '@/testing-library'
// Warm the module the hook imports lazily, so its import settles within a microtask drain.
import '@/mcp-server/remote-listener'
import { useThunderboltMcpBridge } from './use-thunderbolt-mcp-bridge'

const lockRequests: { name: string; signal: AbortSignal }[] = []
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

// The real listener asks for the tab lock first; a lock that is never granted records the start without binding.
const fakeLocks = {
  request: (name: string, { signal }: { signal: AbortSignal }) => {
    lockRequests.push({ name, signal })
    return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
  },
}

const settle = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

describe('useThunderboltMcpBridge remote listener', () => {
  let wrapper: ({ children }: { children: ReactNode }) => ReactNode

  beforeEach(async () => {
    await setupTestDatabase()
    useMcpRemoteStore.getState().clear()
    Object.defineProperty(navigator, 'locks', { value: fakeLocks, configurable: true })
    lockRequests.length = 0
    wrapper = createTestProvider({ authClient: createMockAuthClient() })
  })

  afterEach(async () => {
    cleanup()
    if (originalLocks) {
      Object.defineProperty(navigator, 'locks', originalLocks)
    } else {
      Reflect.deleteProperty(navigator, 'locks')
    }
    useMcpRemoteStore.getState().clear()
    await teardownTestDatabase()
  })

  it('does not start while remote access is off', async () => {
    renderHook(() => useThunderboltMcpBridge(), { wrapper })
    await settle()
    expect(lockRequests).toHaveLength(0)
  })

  it('starts when enabled with the stored key and aborts when disabled', async () => {
    renderHook(() => useThunderboltMcpBridge(), { wrapper })
    act(() => useMcpRemoteStore.getState().setEnabled(true))
    await settle()

    expect(lockRequests).toHaveLength(1)
    expect(lockRequests[0].name).toBe('thunderbolt-mcp-remote')
    expect(lockRequests[0].signal.aborted).toBe(false)

    act(() => useMcpRemoteStore.getState().setEnabled(false))
    await settle()
    expect(lockRequests[0].signal.aborted).toBe(true)
  })

  it('restarts with the new key after a key reset', async () => {
    renderHook(() => useThunderboltMcpBridge(), { wrapper })
    act(() => useMcpRemoteStore.getState().setEnabled(true))
    await settle()
    act(() => useMcpRemoteStore.getState().resetKey())
    await settle()

    expect(lockRequests).toHaveLength(2)
    expect(lockRequests[0].signal.aborted).toBe(true)
    expect(lockRequests[1].signal.aborted).toBe(false)
  })

  it('keeps remote access enabled when the listener fails', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    Object.defineProperty(navigator, 'locks', {
      value: { request: () => Promise.reject(new Error('bind failed')) },
      configurable: true,
    })
    renderHook(() => useThunderboltMcpBridge(), { wrapper })
    act(() => useMcpRemoteStore.getState().setEnabled(true))
    await settle()

    expect(useMcpRemoteStore.getState().enabled).toBe(true)
    errorSpy.mockRestore()
  })
})
