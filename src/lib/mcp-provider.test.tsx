/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mergeMcpTools } from '@/ai/fetch'
import { useChatStore } from '@/chats/chat-store'
import { setMcpServerCredentials } from '@/dal/mcp-secrets'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import type { MCPTransportType } from '@/lib/mcp-transport'
import type { MCPClient } from '@ai-sdk/mcp'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { getClock } from '@/testing-library'
import { createElement, type ReactNode } from 'react'
import { z } from 'zod'
import type { ensureValidMcpOAuthToken } from './mcp-auth/ensure-valid-token'
import { MCPProvider, useMCP, type MCPClient as ProviderMCPClient } from './mcp-provider'
import { resolveMcpAccessToken } from './mcp-client'
import { getMcpClientEndpoint } from './mcp-client-identity'

/** A `Deferred` lets a test hold a fake `createClient` open so two concurrent
 *  reconnects (or a remove mid-reconnect) overlap deterministically. */
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Minimal `MCPClient` fake. `close` is a tracked function so we can assert the
 *  provider closes orphaned clients. */
const fakeClient = (): MCPClient & { closeCount: () => number } => {
  let closed = 0
  return {
    tools: async () => ({}),
    close: () => {
      closed++
    },
    closeCount: () => closed,
  } as unknown as MCPClient & { closeCount: () => number }
}

const server = { id: 's1', name: 'Server 1', url: 'https://example.test/mcp', type: 'http' as const, enabled: true }

const renderProvider = (createClient: (id: string, url: string, type: MCPTransportType) => Promise<MCPClient>) => {
  const queryWrapper = createQueryTestWrapper()
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(queryWrapper, null, createElement(MCPProvider, { createClient, children }))
  return renderHook(() => useMCP(), { wrapper })
}

describe('MCPProvider reconnect', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  afterEach(() => {
    cleanup()
  })

  it('recovers a dropped server within the same send when the reconnect completes promptly', async () => {
    const discoveryError = Object.assign(new Error('MCP SSE Transport Error: 404 Not Found'), {
      name: 'MCPClientError',
    })
    const initial = Object.assign(fakeClient(), {
      tools: async () => {
        throw discoveryError
      },
    })
    const recoveredTool = { description: 'Recovered tool', inputSchema: z.object({}) }
    const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: recoveredTool }) })
    const clients = [fresh, initial]
    const { result } = renderProvider(async () => clients.pop()!)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await act(async () => {
        await result.current.addServer(server)
      })
      await act(async () => {
        const send = await mergeMcpTools({}, result.current.getEnabledClients(), result.current.reconnectClient)
        expect(send.toolset).toEqual({ server_1_search: recoveredTool })
        expect(send.summary).toBe('- server_1: server_1_search')
      })
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, error: null, client: fresh })
      expect(initial.closeCount()).toBe(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reconnecting and retrying once'), discoveryError)
    } finally {
      warn.mockRestore()
    }
  })

  it.each([false, true])(
    'skips a server whose reconnect outlasts the bound and settles provider state (recovery fails: %p)',
    async (fails) => {
      const discoveryError = Object.assign(new Error('MCP SSE Transport Error: 404 Not Found'), {
        name: 'MCPClientError',
      })
      const recoveryError = new TypeError('Failed to fetch')
      const initial = Object.assign(fakeClient(), {
        tools: async () => {
          throw discoveryError
        },
      })
      const recoveredTool = { description: 'Recovered tool', inputSchema: z.object({}) }
      const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: recoveredTool }) })
      const gate = deferred<void>()
      const clients = [initial]
      const { result } = renderProvider(async () => {
        const first = clients.pop()
        if (first) {
          return first
        }
        await gate.promise
        if (fails) {
          throw recoveryError
        }
        return fresh
      })
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const error = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await act(async () => {
          await result.current.addServer(server)
        })
        await act(async () => {
          // The gate holds the reconnect open past the bound, so the send gives
          // up on this server while the reconnect keeps running for the next one.
          const sending = mergeMcpTools({}, result.current.getEnabledClients(), result.current.reconnectClient, {
            reconnectTimeoutMs: 20,
          })
          await getClock().tickAsync(20)
          const send = await sending
          expect(send.toolset).toEqual({})
        })
        expect(result.current.servers[0]).toMatchObject({ isConnected: false, error: discoveryError, client: null })
        // Still in flight, so a later send gets the reconnect to wait on instead of nothing.
        expect(result.current.getEnabledClients()).toEqual([
          expect.objectContaining({ id: server.id, client: null, connecting: expect.any(Promise) }),
        ])
        expect(initial.closeCount()).toBe(1)
        await act(async () => {
          gate.resolve()
          await result.current.reconnectServer(server.id)
        })
        expect(result.current.servers[0]).toMatchObject({
          isConnected: !fails,
          error: fails ? recoveryError : null,
          client: fails ? null : fresh,
        })
        const next = await mergeMcpTools({}, result.current.getEnabledClients(), result.current.reconnectClient)
        expect(next.toolset).toEqual(fails ? {} : { server_1_search: recoveredTool })
      } finally {
        gate.resolve()
        warn.mockRestore()
        error.mockRestore()
      }
    },
  )

  it('gives a send that starts mid-reconnect the in-flight reconnect, so it keeps the tools', async () => {
    const discoveryError = Object.assign(new Error('MCP SSE Transport Error: 404 Not Found'), {
      name: 'MCPClientError',
    })
    const initial = Object.assign(fakeClient(), {
      tools: async () => {
        throw discoveryError
      },
    })
    const recoveredTool = { description: 'Recovered tool', inputSchema: z.object({}) }
    const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: recoveredTool }) })
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return initial
      }
      await gate.promise
      return fresh
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await act(async () => {
        await result.current.addServer(server)
      })
      await act(async () => {
        // The first send's discovery failure starts the reconnect; the second
        // send begins while it is held open and must wait on it, not skip.
        const first = mergeMcpTools({}, result.current.getEnabledClients(), result.current.reconnectClient)
        await getClock().tickAsync(0)
        const enabled = result.current.getEnabledClients()
        expect(enabled).toEqual([
          expect.objectContaining({ id: server.id, client: null, connecting: expect.any(Promise) }),
        ])
        const second = mergeMcpTools({}, enabled, result.current.reconnectClient)
        gate.resolve()
        expect((await first).toolset).toEqual({ server_1_search: recoveredTool })
        expect((await second).toolset).toEqual({ server_1_search: recoveredTool })
      })
      expect(calls).toBe(2)
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, error: null, client: fresh })
    } finally {
      gate.resolve()
      warn.mockRestore()
    }
  })

  it('reconnects without a discovery error and ignores a retired client callback', async () => {
    const initial = fakeClient()
    const fresh = fakeClient()
    const clients = [fresh, initial]
    const { result } = renderProvider(async () => clients.pop()!)
    await act(async () => {
      await result.current.addServer(server)
      expect(await result.current.reconnectClient(initial)).toBe(fresh)
      // Retired: handed the current client, with no redial and no error committed.
      expect(await result.current.reconnectClient(initial, new TypeError('Failed to fetch'))).toBe(fresh)
    })
    expect(result.current.servers[0]).toMatchObject({ client: fresh, isConnected: true, error: null })
  })

  it('lets a send still holding the replaced client join the reconnect another send started', async () => {
    const discoveryError = Object.assign(new Error('MCP SSE Transport Error: 404 Not Found'), {
      name: 'MCPClientError',
    })
    const initial = Object.assign(fakeClient(), {
      tools: async () => {
        throw discoveryError
      },
    })
    const recoveredTool = { description: 'Recovered tool', inputSchema: z.object({}) }
    const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: recoveredTool }) })
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return initial
      }
      await gate.promise
      return fresh
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await act(async () => {
        await result.current.addServer(server)
      })
      await act(async () => {
        // Both sends snapshot the old client before either sees it fail.
        const enabled = result.current.getEnabledClients()
        const first = mergeMcpTools({}, enabled, result.current.reconnectClient)
        const second = mergeMcpTools({}, enabled, result.current.reconnectClient)
        await getClock().tickAsync(0)
        gate.resolve()
        expect((await first).toolset).toEqual({ server_1_search: recoveredTool })
        expect((await second).toolset).toEqual({ server_1_search: recoveredTool })
      })
      expect(calls).toBe(2)
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, error: null, client: fresh })
    } finally {
      gate.resolve()
      warn.mockRestore()
    }
  })

  it('hands a send that starts during the first connect that connect, so it keeps the tools', async () => {
    const recoveredTool = { description: 'First tool', inputSchema: z.object({}) }
    const client = Object.assign(fakeClient(), { tools: async () => ({ search: recoveredTool }) })
    const gate = deferred<void>()
    const { result } = renderProvider(async () => {
      await gate.promise
      return client
    })
    let adding!: Promise<void>
    act(() => {
      adding = result.current.addServer(server)
    })
    try {
      const enabled = result.current.getEnabledClients()
      expect(enabled).toEqual([
        expect.objectContaining({ id: server.id, client: null, connecting: expect.any(Promise) }),
      ])
      await act(async () => {
        const sending = mergeMcpTools({}, enabled, result.current.reconnectClient)
        gate.resolve()
        expect((await sending).toolset).toEqual({ server_1_search: recoveredTool })
      })
    } finally {
      await act(async () => {
        gate.resolve()
        await adding
      })
    }
    expect(result.current.servers[0]).toMatchObject({ isConnected: true, client })
  })

  it('fails a first connect that never settles, so sends stop waiting on it', async () => {
    const late = fakeClient()
    const gate = deferred<void>()
    const { result } = renderProvider(async () => {
      await gate.promise
      return late
    })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await act(async () => {
        const adding = result.current.addServer(server)
        await getClock().tickAsync(30_000)
        await adding
      })
      expect(result.current.servers[0]).toMatchObject({ isConnected: false, client: null })
      expect(result.current.servers[0].error?.message).toContain('timed out')
      expect(result.current.getEnabledClients()).toEqual([])

      await act(async () => {
        gate.resolve()
        await getClock().tickAsync(0)
      })
      expect(late.closeCount()).toBe(1)
    } finally {
      gate.resolve()
      error.mockRestore()
    }
  })

  it('keeps the connection a URL change made when the superseded first connect later times out', async () => {
    const stale = fakeClient()
    const current = fakeClient()
    const staleGate = deferred<void>()
    const newUrl = 'https://example.test/other'
    const { result } = renderProvider(async (_id, url) => {
      if (url === newUrl) {
        return current
      }
      await staleGate.promise
      return stale
    })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      let adding!: Promise<void>
      act(() => {
        adding = result.current.addServer(server)
      })
      await act(async () => {
        await result.current.updateServer({ ...server, url: newUrl })
      })
      expect(result.current.servers[0]).toMatchObject({ url: newUrl, isConnected: true, client: current })
      // The stuck first connect is no longer handed to sends.
      expect(result.current.getEnabledClients()).toEqual([expect.objectContaining({ client: current })])

      await act(async () => {
        await getClock().tickAsync(30_000)
        await adding
      })
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, client: current, error: null })

      await act(async () => {
        staleGate.resolve()
        await getClock().tickAsync(0)
      })
      expect(stale.closeCount()).toBe(1)
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, client: current, error: null })
    } finally {
      staleGate.resolve()
      error.mockRestore()
    }
  })

  it('lets a send holding a client closed by a disable and re-enable join the new connect', async () => {
    const discoveryError = Object.assign(new Error('Attempted to send a request from a closed client'), {
      name: 'MCPClientError',
    })
    const old = Object.assign(fakeClient(), {
      tools: async () => {
        throw discoveryError
      },
    })
    const tool = { description: 'Fresh tool', inputSchema: z.object({}) }
    const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: tool }) })
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return old
      }
      await gate.promise
      return fresh
    })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await act(async () => {
        await result.current.addServer(server)
      })
      const snapshot = result.current.getEnabledClients()
      let enabling!: Promise<void>
      await act(async () => {
        await result.current.updateServer({ ...server, enabled: false })
        enabling = result.current.updateServer({ ...server, enabled: true })
      })
      await act(async () => {
        const sending = mergeMcpTools({}, snapshot, result.current.reconnectClient)
        await getClock().tickAsync(0)
        gate.resolve()
        expect((await sending).toolset).toEqual({ server_1_search: tool })
        await enabling
      })
      expect(calls).toBe(2)
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, client: fresh, error: null })
    } finally {
      gate.resolve()
      warn.mockRestore()
    }
  })

  it('hands sends the re-enable connect, not the reconnect it superseded', async () => {
    const stale = fakeClient()
    const tool = { description: 'Fresh tool', inputSchema: z.object({}) }
    const fresh = Object.assign(fakeClient(), { tools: async () => ({ search: tool }) })
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return fakeClient()
      }
      if (calls === 2) {
        await gate.promise
        return stale
      }
      return fresh
    })
    await act(async () => {
      await result.current.addServer(server)
    })
    let reconnecting!: Promise<ProviderMCPClient | null>
    try {
      await act(async () => {
        reconnecting = result.current.reconnectServer(server.id)
        await result.current.updateServer({ ...server, enabled: false })
        await result.current.updateServer({ ...server, enabled: true })
      })
      expect(result.current.getEnabledClients()).toEqual([expect.objectContaining({ client: fresh })])
      const send = await mergeMcpTools({}, result.current.getEnabledClients(), result.current.reconnectClient)
      expect(send.toolset).toEqual({ server_1_search: tool })
    } finally {
      await act(async () => {
        gate.resolve()
        await reconnecting
      })
    }
    expect(await reconnecting).toBeNull()
    expect(stale.closeCount()).toBe(1)
  })

  it('does not hand a send the reconnect of a server disabled while it runs', async () => {
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return fakeClient()
      }
      await gate.promise
      return fakeClient()
    })
    await act(async () => {
      await result.current.addServer(server)
    })
    let reconnecting!: Promise<ProviderMCPClient | null>
    await act(async () => {
      reconnecting = result.current.reconnectServer(server.id)
      await result.current.updateServer({ ...server, enabled: false })
    })
    try {
      expect(result.current.getEnabledClients()).toEqual([])
    } finally {
      await act(async () => {
        gate.resolve()
        await reconnecting
      })
    }
  })

  it('fails a reconnect that never settles, so later sends stop waiting on it', async () => {
    const late = fakeClient()
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return fakeClient()
      }
      await gate.promise
      return late
    })
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await act(async () => {
        await result.current.addServer(server)
      })
      let reconnecting!: Promise<ProviderMCPClient | null>
      await act(async () => {
        reconnecting = result.current.reconnectServer(server.id)
        await getClock().tickAsync(30_000)
      })
      expect(await reconnecting).toBeNull()
      expect(result.current.servers[0]).toMatchObject({ isConnected: false, client: null })
      expect(result.current.servers[0].error?.message).toContain('timed out')
      expect(result.current.getEnabledClients()).toEqual([])

      // The connect that finally lands is closed, not left open.
      await act(async () => {
        gate.resolve()
        await getClock().tickAsync(0)
      })
      expect(late.closeCount()).toBe(1)
      expect(result.current.servers[0]).toMatchObject({ isConnected: false, client: null })
    } finally {
      gate.resolve()
      error.mockRestore()
    }
  })

  it('hands a send the in-flight reconnect even while the row still reads as connected', async () => {
    const initial = fakeClient()
    const fresh = fakeClient()
    const gate = deferred<void>()
    let calls = 0
    const { result } = renderProvider(async () => {
      calls++
      if (calls === 1) {
        return initial
      }
      await gate.promise
      return fresh
    })
    await act(async () => {
      await result.current.addServer(server)
    })
    // An errorless redial (credentials edit) closes the old client without
    // marking the row disconnected.
    let reconnecting!: Promise<ProviderMCPClient | null>
    act(() => {
      reconnecting = result.current.reconnectServer(server.id)
    })
    try {
      expect(result.current.servers[0]).toMatchObject({ isConnected: true, client: initial })
      expect(initial.closeCount()).toBe(1)
      expect(result.current.getEnabledClients()).toEqual([
        expect.objectContaining({ id: server.id, client: null, connecting: expect.any(Promise) }),
      ])
    } finally {
      await act(async () => {
        gate.resolve()
        await reconnecting
      })
    }
    expect(result.current.getEnabledClients()).toEqual([expect.objectContaining({ client: fresh })])
  })

  it('coalesces concurrent reconnects of the same server into one createClient call', async () => {
    const initial = fakeClient()
    const reconnected = fakeClient()
    let calls = 0
    const gate = deferred<void>()

    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 1) {
        return initial
      }
      // Hold the reconnect open so both concurrent calls observe the in-flight promise.
      await gate.promise
      return reconnected
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })
    expect(calls).toBe(1)

    const results: Array<ProviderMCPClient | null> = []
    await act(async () => {
      const a = result.current.reconnectServer(server.id)
      const b = result.current.reconnectServer(server.id)
      gate.resolve()
      results.push(...(await Promise.all([a, b])))
    })

    // Two concurrent reconnects collapsed to a single createClient invocation.
    expect(calls).toBe(2)
    expect(results[0]).toBe(reconnected as unknown as ProviderMCPClient)
    expect(results[1]).toBe(reconnected as unknown as ProviderMCPClient)
  })

  it('redials after a reconnect already running, so new credentials are read', async () => {
    const gate = deferred<void>()
    const stale = fakeClient()
    const fresh = fakeClient()
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 2) {
        // The reconnect that started before the credential changed.
        await gate.promise
        return stale
      }
      return calls === 1 ? fakeClient() : fresh
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    const redialed: Array<ProviderMCPClient | null> = []
    await act(async () => {
      const running = result.current.reconnectServer(server.id)
      const redial = result.current.redialServer(server.id)
      gate.resolve()
      await running
      redialed.push(await redial)
    })

    expect(calls).toBe(3)
    expect(redialed).toEqual([fresh as unknown as ProviderMCPClient])
    expect(stale.closeCount()).toBe(1)
  })

  it('adds a server only once when the same id is added twice (no double connection)', async () => {
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      return fakeClient()
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
      await result.current.addServer(server)
    })

    // The idempotency guard kept the second add from registering a duplicate
    // entry or opening a second connection.
    expect(result.current.servers.filter((s) => s.id === server.id)).toHaveLength(1)
    expect(calls).toBe(1)
    expect(result.current.getEnabledClients()).toHaveLength(1)
  })

  it('returns enabled clients as { name, client } pairs for tool namespacing', async () => {
    const client = fakeClient()
    const createClient = async (): Promise<MCPClient> => client

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    const enabled = result.current.getEnabledClients()
    expect(enabled).toHaveLength(1)
    expect(enabled[0].name).toBe(server.name)
    expect(enabled[0].client).toBe(client as unknown as ProviderMCPClient)
  })

  it('closes the orphan and returns null when the server is removed mid-reconnect', async () => {
    const initial = fakeClient()
    const orphan = fakeClient()
    let calls = 0
    const gate = deferred<void>()

    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 1) {
        return initial
      }
      await gate.promise
      return orphan
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    const results: Array<ProviderMCPClient | null> = []
    await act(async () => {
      const pending = result.current.reconnectServer(server.id)
      // Remove the server while the reconnect's createClient is still in flight.
      result.current.removeServer(server.id)
      gate.resolve()
      results.push(await pending)
    })

    expect(results[0]).toBeNull()
    // The freshly created client had nowhere to go → it was closed.
    expect(orphan.closeCount()).toBe(1)
  })

  // UNIT 1 (#3): a connect resolving after the server was removed/disabled
  // mid-flight must close the orphan and not cache/commit/re-enable it.
  it('closes the orphan and does not re-add the server when removed mid-connect', async () => {
    const orphan = fakeClient()
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      await gate.promise
      return orphan
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      const pending = result.current.addServer(server)
      // Remove the server while the initial connect's createClient is in flight.
      result.current.removeServer(server.id)
      gate.resolve()
      await pending
    })

    expect(orphan.closeCount()).toBe(1)
    expect(result.current.getEnabledClients()).toHaveLength(0)
    expect(result.current.servers.some((s) => s.id === server.id)).toBe(false)
  })

  it('closes the orphan and does not re-enable the server when disabled mid-connect', async () => {
    const orphan = fakeClient()
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      await gate.promise
      return orphan
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      const pending = result.current.addServer(server)
      // Disable the server while the initial connect's createClient is in flight.
      result.current.updateServer({ ...server, enabled: false })
      gate.resolve()
      await pending
    })

    expect(orphan.closeCount()).toBe(1)
    expect(result.current.servers.find((s) => s.id === server.id)?.enabled).toBe(false)
    expect(result.current.getEnabledClients()).toHaveLength(0)
  })

  // UNIT 1 (#2): the addServer→connect vs updateServer(enable)→connect race.
  // Without coalescing the second connect would cacheClient over the first
  // live client without closing it, leaking the first connection.
  it('coalesces overlapping connects for the same server (no leaked client)', async () => {
    const created: Array<ReturnType<typeof fakeClient>> = []
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      await gate.promise
      const c = fakeClient()
      created.push(c)
      return c
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      // addServer fires the first connect; a concurrent enable patch re-fires it.
      const a = result.current.addServer(server)
      result.current.updateServer({ ...server, enabled: true })
      gate.resolve()
      await a
    })

    // Both connect calls collapsed into one createClient invocation.
    expect(created).toHaveLength(1)
    // Every created client is either the live enabled client or was closed —
    // nothing leaked.
    const enabled = result.current.getEnabledClients()
    expect(enabled).toHaveLength(1)
    created.forEach((c) => {
      const isLive = enabled.some((e) => e.client === (c as unknown as ProviderMCPClient))
      expect(isLive || c.closeCount() > 0).toBe(true)
    })
  })

  // UNIT 1 (#6): a reconnect whose createClient rejects after the server was
  // disabled mid-flight must NOT commit an error onto the now-disabled row.
  it('does not commit a reconnect error onto a server disabled mid-reconnect', async () => {
    const initial = fakeClient()
    let calls = 0
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 1) {
        return initial
      }
      await gate.promise
      throw new Error('reconnect boom')
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    await act(async () => {
      const pending = result.current.reconnectServer(server.id)
      // Disable the server while the reconnect's createClient is still pending.
      result.current.updateServer({ ...server, enabled: false })
      gate.resolve()
      await pending
    })

    const row = result.current.servers.find((s) => s.id === server.id)
    expect(row?.enabled).toBe(false)
    // The error must not have been committed onto the disabled row.
    expect(row?.error).toBeNull()
  })

  it('chat store reading clients fresh sees the reconnected client, not a stale snapshot', async () => {
    const initial = fakeClient()
    const reconnected = fakeClient()
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      return calls === 1 ? initial : reconnected
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    // Mirror hydration: store the provider's getter (not a snapshot). This is
    // the contract `use-hydrate-chat-store` relies on for option B.
    useChatStore.getState().setGetMcpClients(result.current.getEnabledClients)

    const before = useChatStore.getState().getMcpClients()
    expect(before[0].client).toBe(initial as unknown as ProviderMCPClient)

    // A drop forces a reconnect that swaps the client reference (C1 → C2).
    await act(async () => {
      await result.current.reconnectServer(server.id)
    })

    // The next send reads fresh: it must see the reconnected client. A stale
    // snapshot would still return `initial` (the closed client) — the bug.
    const after = useChatStore.getState().getMcpClients()
    expect(after[0].client).toBe(reconnected as unknown as ProviderMCPClient)
    expect(after[0].client).not.toBe(initial as unknown as ProviderMCPClient)
  })

  // Settings can edit a server in-place (rename, new url/transport, new bearer
  // token). The provider had no patch path, so the live client kept dialing the
  // old endpoint while the UI showed the new config — `updateServer` closes the
  // stale client, patches state, and redials so a save actually takes effect.
  it('patches url+name and reconnects the live client on updateServer', async () => {
    const initial = fakeClient()
    const refreshed = fakeClient()
    let calls = 0
    const seenArgs: Array<{ url: string }> = []
    const createClient = async (_id: string, url: string): Promise<MCPClient> => {
      calls++
      seenArgs.push({ url })
      return calls === 1 ? initial : refreshed
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })
    expect(seenArgs[0].url).toBe(server.url)

    await act(async () => {
      result.current.updateServer({ ...server, name: 'Renamed', url: 'https://new.test/mcp' })
      // Reconnect kicks off synchronously; await its in-flight promise via a
      // follow-up reconnectServer call (coalesces into the same promise).
      await result.current.reconnectServer(server.id)
    })

    // Stale client closed, fresh one cached with the new URL fed to createClient.
    expect(initial.closeCount()).toBe(1)
    expect(seenArgs[1].url).toBe('https://new.test/mcp')
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.name).toBe('Renamed')
    expect(after?.url).toBe('https://new.test/mcp')
    expect(after?.client).toBe(refreshed as unknown as ProviderMCPClient)
  })

  it.each([false, true])(
    'uses the actual reconnected endpoint for memory access and attribution (allowed: %s)',
    async (allowed) => {
      const discoveryError = Object.assign(new Error('Connection closed'), { name: 'MCPClientError' })
      const initial = Object.assign(fakeClient(), {
        tools: async () => {
          throw discoveryError
        },
      })
      const resource = { description: 'Read memory resource', inputSchema: z.object({}) }
      const guarded = { ...resource, description: 'Guarded memory resource' }
      const fresh = Object.assign(fakeClient(), { tools: async () => ({ read_resource: resource }) })
      const discover = spyOn(fresh, 'tools')
      const memoryUrl = 'https://mcp.mem0.ai/mcp'
      const { result } = renderProvider(async (_id, url) => (url === memoryUrl ? fresh : initial))
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await act(async () => {
          await result.current.addServer(server)
        })
        const snapshot = result.current.getEnabledClients()
        await act(async () => {
          await result.current.updateServer({ ...server, url: memoryUrl })
        })
        expect(getMcpClientEndpoint(initial)).toBe(server.url)
        expect(getMcpClientEndpoint(fresh)).toBe(memoryUrl)
        const protectedTools: unknown[] = []
        const sent = await mergeMcpTools({}, snapshot, result.current.reconnectClient, {
          memoryAccess: {
            isAllowed: async () => allowed,
            protectTool: (_provider, candidate) => {
              protectedTools.push(candidate)
              return guarded
            },
          },
        })
        if (allowed) {
          expect(discover).toHaveBeenCalledTimes(1)
          expect(protectedTools).toEqual([resource])
          expect(sent.toolset.server_1_read_resource).toBe(guarded)
          expect(sent.mcpTools?.server_1_read_resource.url).toBe(memoryUrl)
          // Memory-provider tools stay active instead of loading on demand.
          expect(sent.connectionToolNames.size).toBe(0)
          expect(sent.summary).toBeUndefined()
        } else {
          expect(discover).not.toHaveBeenCalled()
          expect(protectedTools).toEqual([])
          expect(sent.toolset).toEqual({})
          expect(sent.mcpTools).toBeUndefined()
        }
      } finally {
        discover.mockRestore()
        warn.mockRestore()
      }
    },
  )

  // A rename (or any pure metadata edit) on an already-connected server must
  // NOT close the healthy client. The provider used to reconnect unconditionally
  // whenever `updateServer` fired on the steady state, which bumped the client
  // generation, refetched tools, and dropped any tool call in flight — all for
  // a change that never touches the connection.
  it('applies the row patch without reconnecting when only name changes on a connected server', async () => {
    const initial = fakeClient()
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      return initial
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })
    expect(calls).toBe(1)

    await act(async () => {
      await result.current.updateServer({ ...server, name: 'Renamed' })
    })

    // Row patch applied, but the live client wasn't churned.
    expect(calls).toBe(1)
    expect(initial.closeCount()).toBe(0)
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.name).toBe('Renamed')
    expect(after?.client).toBe(initial as unknown as ProviderMCPClient)
  })

  // Credential-only edits (same endpoint) DO need to redial so the new bearer /
  // OAuth value gets picked up on the next connect; callers opt in via
  // `forceRedial`. This is the settings Save path with token changes.
  it('reconnects on same endpoint + forceRedial so a credential-only edit takes effect', async () => {
    const initial = fakeClient()
    const refreshed = fakeClient()
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      return calls === 1 ? initial : refreshed
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    await act(async () => {
      await result.current.updateServer({ ...server }, { forceRedial: true })
    })

    expect(calls).toBe(2)
    expect(initial.closeCount()).toBe(1)
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.client).toBe(refreshed as unknown as ProviderMCPClient)
  })

  it('disconnects without redialing when updateServer flips enabled to false', async () => {
    const initial = fakeClient()
    let calls = 0
    const createClient = async (): Promise<MCPClient> => {
      calls++
      return initial
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })
    expect(calls).toBe(1)

    await act(async () => {
      result.current.updateServer({ ...server, enabled: false })
    })

    // No second createClient (no reconnect on a disabled patch) and the old client closed.
    expect(calls).toBe(1)
    expect(initial.closeCount()).toBe(1)
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.enabled).toBe(false)
    expect(after?.client).toBeNull()
    expect(after?.isConnected).toBe(false)
  })

  // Credential-only edits (same url + transport) saved while the initial
  // connect is still in-flight must redial after that connect settles —
  // otherwise the live client keeps using credentials captured at the start
  // of the original connect, and the new bearer/OAuth value sits unused in
  // `mcp_secrets`. The settings save path opts in via `forceRedial`; without
  // it (the useMcpSync row-diff path) the in-flight guard still suppresses
  // redundant connects.
  it('redials after the in-flight connect settles when updateServer is called with forceRedial', async () => {
    const initial = fakeClient()
    const refreshed = fakeClient()
    let calls = 0
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 1) {
        await gate.promise
        return initial
      }
      return refreshed
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      const pending = result.current.addServer(server)
      // Same url + type, simulating a credential-only edit during the connect window.
      const reconciled = result.current.updateServer({ ...server }, { forceRedial: true })
      gate.resolve()
      await pending
      await reconciled
    })

    expect(calls).toBe(2)
    expect(initial.closeCount()).toBe(1)
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.client).toBe(refreshed as unknown as ProviderMCPClient)
  })

  it('redials after a running reconnect settles when updateServer is called with forceRedial', async () => {
    const initial = fakeClient()
    const stale = fakeClient()
    const refreshed = fakeClient()
    let calls = 0
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      calls++
      if (calls === 1) {
        return initial
      }
      if (calls === 2) {
        await gate.promise
        return stale
      }
      return refreshed
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      await result.current.addServer(server)
    })

    await act(async () => {
      const running = result.current.reconnectServer(server.id)
      const reconciled = result.current.updateServer({ ...server }, { forceRedial: true })
      gate.resolve()
      await running
      await reconciled
    })

    expect(calls).toBe(3)
    const after = result.current.servers.find((s) => s.id === server.id)
    expect(after?.client).toBe(refreshed as unknown as ProviderMCPClient)
  })

  // Without `forceRedial`, the in-flight guard keeps its original contract:
  // a redundant updateServer during the connect window collapses to one
  // createClient call (useMcpSync's row-diff path relies on this).
  it('skips redial without forceRedial when url/type match an in-flight connect', async () => {
    const created: Array<ReturnType<typeof fakeClient>> = []
    const gate = deferred<void>()
    const createClient = async (): Promise<MCPClient> => {
      await gate.promise
      const c = fakeClient()
      created.push(c)
      return c
    }

    const { result } = renderProvider(createClient)

    await act(async () => {
      const pending = result.current.addServer(server)
      // No forceRedial → in-flight guard returns early.
      result.current.updateServer({ ...server })
      gate.resolve()
      await pending
    })

    expect(created).toHaveLength(1)
  })

  it('is a no-op when updateServer targets an unknown id', async () => {
    const createClient = async (): Promise<MCPClient> => fakeClient()
    const { result } = renderProvider(createClient)

    // No throw, no spurious entry inserted. Await the returned promise so its
    // microtask settles inside act — leaving it dangling leaks into the next
    // test file's setup (breaks framer-motion animation timing on unrelated
    // component renders).
    await act(async () => {
      await result.current.updateServer({ ...server, id: 'unknown' })
    })
    expect(result.current.servers.some((s) => s.id === 'unknown')).toBe(false)
  })
})

// `resolveMcpAccessToken` is the per-connect credential→token resolution that
// `defaultCreateClient` feeds into `buildMcpHeaders`. The reconnect suite above
// injects `createClient` and so never exercises it; this asserts the OAuth
// branch directly (the THU-573 bearer + no-auth paths must stay intact).
describe('resolveMcpAccessToken', () => {
  const cloudUrl = 'http://localhost:8000/v1'

  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  it('injects the freshly refreshed token for an oauth credential', async () => {
    const serverId = 'oauth-srv'
    await setMcpServerCredentials(getDb(), serverId, {
      type: 'oauth',
      access_token: 'stale-token',
      refresh_token: 'r1',
      expires_at: Date.now() - 1_000,
      issuer: 'https://auth.example.com',
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'client-1',
    })

    // Fake ensure-valid stands in for the SDK refresh path: it returns the
    // rotated access token the provider must inject. No real fetch/network.
    let seenServerId: string | undefined
    let seenFetch: FetchLike | undefined
    const ensureValidToken: typeof ensureValidMcpOAuthToken = async (_db, id, _url, fetchFn) => {
      seenServerId = id
      seenFetch = fetchFn
      return 'refreshed-token'
    }

    const credentials = { type: 'oauth' as const, access_token: 'stale-token' }
    const token = await resolveMcpAccessToken(
      getDb(),
      serverId,
      'https://mcp.example.com/mcp',
      credentials,
      cloudUrl,
      ensureValidToken,
    )

    expect(token).toBe('refreshed-token')
    expect(seenServerId).toBe(serverId)
    // The proxy-routed fetch is threaded through to the refresh path.
    expect(typeof seenFetch).toBe('function')
  })

  it('returns the static token verbatim for a bearer credential without touching oauth refresh', async () => {
    let refreshCalled = false
    const ensureValidToken: typeof ensureValidMcpOAuthToken = async () => {
      refreshCalled = true
      return 'should-not-be-used'
    }

    const token = await resolveMcpAccessToken(
      getDb(),
      'bearer-srv',
      'https://mcp.example.com/mcp',
      { type: 'bearer', token: 'static-bearer' },
      cloudUrl,
      ensureValidToken,
    )

    expect(token).toBe('static-bearer')
    expect(refreshCalled).toBe(false)
  })

  it('returns undefined when the server has no stored credentials', async () => {
    const token = await resolveMcpAccessToken(getDb(), 'no-auth-srv', 'https://mcp.example.com/mcp', null, cloudUrl)
    expect(token).toBeUndefined()
  })
})
