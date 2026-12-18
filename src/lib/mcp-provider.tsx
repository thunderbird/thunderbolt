/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { createMCPClient } from '@ai-sdk/mcp'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useDatabase, useHttpClient } from '@/contexts'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { isUnauthorizedError } from './mcp-unauthorized-error'
import { withDeadline } from './timeout'
import type { MCPTransportType } from './mcp-transport'
import { bindMcpClientEndpoint } from './mcp-client-identity'

type SdkMcpClient = Awaited<ReturnType<typeof createMCPClient>>
type MCPTools = Awaited<ReturnType<SdkMcpClient['tools']>>

/** The application-facing MCP client contract; keep it narrower than the SDK
 * client so consumers and tests depend only on capabilities Thunderbolt uses. */
type MCPClient = {
  tools: () => Promise<MCPTools>
  close: () => void | Promise<void>
}

type MCPServer = {
  id: string
  name: string
  url: string
  type: MCPTransportType
  enabled: boolean
  /** Set for a server the org manages. `viaProxy` routes it through the backend, which adds its key. */
  org?: { viaProxy: boolean }
}

export type MCPServerConnection = MCPServer & {
  client: MCPClient | null
  isConnected: boolean
  error: Error | null
}

/** Reconnect a dropped MCP client at the `tools()` boundary. Looks up the
 *  server behind `client` and returns a freshly connected client, or null when
 *  the server is gone/disabled or the reconnect failed. A discovery error is
 *  surfaced while recovery runs and cleared when the connection succeeds. A
 *  client the provider already replaced joins the in-flight reconnect or gets
 *  the current client, without redialing or surfacing its error. */
type ReconnectClient = (client: MCPClient, error?: Error) => Promise<MCPClient | null>

/** An enabled server's client paired with its identity. `name` is the
 *  tool-namespacing prefix consumed by `mergeMcpTools` so different servers'
 *  tools don't collide; `name` and `url` flow through to the assistant message's
 *  `mcpTools` metadata so chat history can resolve a tool call back to its
 *  server (name, url, icon). A server still connecting (first connect or
 *  reconnect) has no client yet and carries that connect instead, so a send can
 *  wait for it rather than drop the server's tools for the turn. */
type NamedMCPClient = { id: string; name: string; url: string } & (
  | { client: MCPClient }
  | { client: null; connecting: Promise<MCPClient | null> }
)

type MCPContextType = {
  servers: MCPServerConnection[]
  getEnabledClients: () => NamedMCPClient[]
  /** The servers as of now, past any commit React hasn't rendered yet: for code that awaits between reads. */
  getServers: () => MCPServerConnection[]
  reconnectServer: (serverId: string) => Promise<MCPClient | null>
  /** Like `reconnectServer`, but never joins a connect that started before the call, so the
   *  new connection reads credentials saved just now. */
  redialServer: (serverId: string) => Promise<MCPClient | null>
  reconnectClient: ReconnectClient
  addServer: (server: MCPServer) => Promise<void>
  removeServer: (serverId: string) => void
  /** Apply a row patch (rename / url / type / enabled) and reconcile the
   *  connection. The row patch is always applied; whether the live client
   *  redials depends on what changed:
   *    - disabled → disconnect;
   *    - disabled→enabled → connect (coalesces with any in-flight initial connect);
   *    - already-enabled + url or type changed → reconnect with the new endpoint;
   *    - already-enabled + endpoint unchanged → no-op unless `forceRedial` is set,
   *      because a pure metadata edit (rename) doesn't need to close a healthy client.
   *  Credentials (bearer or OAuth) live in `mcp_secrets`; `defaultCreateClient`
   *  re-reads them on every connect. Set `forceRedial` when the caller just wrote
   *  credentials so the redial fires even on the endpoint-unchanged path — and,
   *  when an initial connect is still in-flight, chains onto it so the new
   *  credentials aren't stranded behind a connect that read the old ones at its
   *  start. Returns a promise that resolves once the reconcile (connect / reconnect /
   *  chained reconnect / no-op) has settled — callers that don't care can ignore it.
   *  No-op when the id isn't tracked yet. */
  updateServer: (server: MCPServer, options?: { forceRedial?: boolean }) => Promise<void>
}

const MCPContext = createContext<MCPContextType | undefined>(undefined)

/** Builds the client for one MCP server. Tests inject a fake via {@link MCPProvider}'s
 *  `createClient` prop without touching the AI SDK / proxy stack. */
type CreateClientFn = (
  serverId: string,
  url: string,
  type: MCPTransportType,
  org?: MCPServer['org'],
) => Promise<MCPClient>

/** Longest a connect or reconnect may run before it fails. Sends wait on an
 *  in-flight connect, so one that never settled would cost every send its wait
 *  and keep Retry joined to it forever. */
const connectDeadlineMs = 30_000

type MCPProviderProps = {
  children: ReactNode
  /** Test-only DI seam. Production builds the real proxy-routed client. */
  createClient?: CreateClientFn
}

export const MCPProvider = ({ children, createClient: injectedCreateClient }: MCPProviderProps) => {
  const [servers, setServers] = useState<MCPServerConnection[]>([])
  const clientRefs = useRef<Map<string, MCPClient>>(new Map())
  // Weak and never pruned: a send can still hold a client the provider has
  // replaced, and must be able to find its server to join the reconnect.
  const clientToServerId = useRef<WeakMap<MCPClient, string>>(new WeakMap())
  const reconnectsInFlight = useRef<Map<string, Promise<MCPClient | null>>>(new Map())
  const connectsInFlight = useRef<Map<string, Promise<MCPClient | null>>>(new Map())
  // The latest connect or reconnect per server. Only it may commit, so an attempt
  // overtaken by a newer one (a URL change mid-connect) can't overwrite its result.
  const latestAttempts = useRef<Map<string, symbol>>(new Map())
  const serversRef = useRef<MCPServerConnection[]>([])
  const cloudUrl = useLocalSettingsStore((s) => s.cloudUrl)
  const db = useDatabase()
  const httpClient = useHttpClient()

  /** Update the server list AND `serversRef` in lockstep — this is the SOLE
   *  writer of `servers`, so the ref stays in sync without a render-phase
   *  mirror. The ref is the synchronous source of truth: async reconnect logic
   *  re-checks it after an await to detect a server removed/disabled mid-flight,
   *  which can't wait for React to flush the render that would otherwise refresh
   *  the ref. */
  const commitServers = (next: (prev: MCPServerConnection[]) => MCPServerConnection[]) => {
    serversRef.current = next(serversRef.current)
    setServers(serversRef.current)
  }

  const defaultCreateClient: CreateClientFn = async (serverId, url, type, org) => {
    // The provider mounts for every chat, but the SDK, transports and OAuth
    // runtime are only needed once an enabled MCP server actually connects.
    const { connectMcpClient, connectOrgMcpClient } = await import('./mcp-client')
    if (org) {
      return connectOrgMcpClient({ httpClient, serverId, url, type, cloudUrl, viaProxy: org.viaProxy })
    }
    return connectMcpClient({ db, httpClient, serverId, url, type, cloudUrl })
  }

  const createClient = injectedCreateClient ?? defaultCreateClient

  /** Cache a freshly connected client and maintain the client→serverId reverse lookup. */
  const cacheClient = (serverId: string, client: MCPClient) => {
    clientRefs.current.set(serverId, client)
    clientToServerId.current.set(client, serverId)
  }

  /** Open a client for `server`, failing after {@link connectDeadlineMs}. A
   *  client that lands after the deadline is closed rather than left open; a
   *  late failure needs nothing, the deadline already reported it. */
  const connectWithDeadline = async (server: MCPServer): Promise<MCPClient> => {
    const connecting = createClient(server.id, server.url, server.type, server.org)
    try {
      const client = await withDeadline(
        connecting,
        connectDeadlineMs,
        () => new Error(`MCP connect timed out after ${connectDeadlineMs}ms`),
      )
      bindMcpClientEndpoint(client, server.url)
      return client
    } catch (err) {
      void connecting.then(closeClient, () => {})
      throw err
    }
  }

  /** Claim the right to commit `serverId`'s connection, superseding any earlier attempt. */
  const startAttempt = (serverId: string): symbol => {
    const attempt = Symbol(serverId)
    latestAttempts.current.set(serverId, attempt)
    return attempt
  }

  /** Whether `attempt` may still commit: the server exists, is enabled, and no
   *  later connect or reconnect has superseded it. */
  const canCommit = (serverId: string, attempt: symbol): boolean => {
    const current = serversRef.current.find((s) => s.id === serverId)
    return Boolean(current?.enabled) && latestAttempts.current.get(serverId) === attempt
  }

  const connectServer = (server: MCPServer): Promise<MCPClient | null> => {
    if (!server.enabled) {
      commitServers((prev) =>
        prev.map((s) =>
          s.id === server.id ? { ...s, client: null, isConnected: false, error: null, enabled: false } : s,
        ),
      )
      return Promise.resolve(null)
    }

    // Coalesce overlapping connects for the same server into one in-flight
    // promise. Two sync consumers can re-fire the enable→connect path before
    // React flushes (the addServer→connect vs updateServer(enable)→connect
    // race), so without this a second createClient could cacheClient over a live
    // client without closing it — leaking the first connection.
    const inFlight = connectsInFlight.current.get(server.id)
    if (inFlight) {
      return inFlight
    }

    const attempt = startAttempt(server.id)
    // A reconnect still running is superseded: stop handing it to sends.
    reconnectsInFlight.current.delete(server.id)
    const promise = (async (): Promise<MCPClient | null> => {
      try {
        const client = await connectWithDeadline(server)

        // The server may have been removed/disabled, or reconnected by a newer
        // attempt, while we were connecting — close the orphan rather than
        // caching/committing (and re-enabling) a client nothing should reach.
        if (!canCommit(server.id, attempt)) {
          closeClient(client)
          return null
        }

        cacheClient(server.id, client)

        commitServers((prev) =>
          prev.map((s) => (s.id === server.id ? { ...s, client, isConnected: true, error: null, enabled: true } : s)),
        )
        return client
      } catch (err) {
        // A 401 means the server requires authorization and is waiting for a
        // credential / OAuth — expected, not a failure. Keep other errors as errors.
        if (isUnauthorizedError(err)) {
          console.warn('MCP server requires authorization:', server.name)
        } else {
          console.error('Failed to connect to MCP server:', server.name, err)
        }
        // Skip committing an error onto a server that was removed/disabled or
        // superseded mid-connect — its row is gone, off, or owned by a newer attempt.
        if (!canCommit(server.id, attempt)) {
          return null
        }
        commitServers((prev) =>
          prev.map((s) =>
            s.id === server.id
              ? { ...s, client: null, isConnected: false, error: err as Error, enabled: server.enabled }
              : s,
          ),
        )
        return null
      }
    })()

    connectsInFlight.current.set(server.id, promise)
    return promise.finally(() => {
      // A reconnect may already have dropped this entry, and a newer connect
      // may own the slot by now.
      if (connectsInFlight.current.get(server.id) === promise) {
        connectsInFlight.current.delete(server.id)
      }
    })
  }

  /** Close a client. Its reverse lookup stays so a retired client still resolves to its server. */
  const closeClient = (client: MCPClient) => {
    if (client.close) {
      try {
        client.close()
      } catch (error) {
        console.error('Error closing MCP client:', error)
      }
    }
  }

  const disconnectServer = (serverId: string) => {
    const client = clientRefs.current.get(serverId)
    if (client) {
      closeClient(client)
    }
    clientRefs.current.delete(serverId)
  }

  const addServer = async (server: MCPServer) => {
    // Idempotency guard against the synchronous source of truth. Two sync
    // consumers can each observe a stale server list and call addServer for the
    // same id before React re-renders — skip the duplicate so the server isn't
    // registered (and connected) twice.
    if (serversRef.current.some((s) => s.id === server.id)) {
      return
    }

    commitServers((prev) => [
      ...prev,
      {
        ...server,
        client: null,
        isConnected: false,
        error: null,
      },
    ])

    if (server.enabled) {
      await connectServer(server)
    }
  }

  const removeServer = (serverId: string) => {
    disconnectServer(serverId)
    commitServers((prev) => prev.filter((s) => s.id !== serverId))
  }

  /** See the `MCPContextType.updateServer` JSDoc for the full contract. */
  const updateServer = async (server: MCPServer, options?: { forceRedial?: boolean }): Promise<void> => {
    const existing = serversRef.current.find((s) => s.id === server.id)
    if (!existing) {
      return
    }

    commitServers((prev) =>
      prev.map((s) =>
        s.id === server.id
          ? { ...s, name: server.name, url: server.url, type: server.type, enabled: server.enabled, org: server.org }
          : s,
      ),
    )

    if (!server.enabled) {
      disconnectServer(server.id)
      commitServers((prev) =>
        prev.map((s) => (s.id === server.id ? { ...s, client: null, isConnected: false, error: null } : s)),
      )
      return
    }

    if (!existing.enabled) {
      await connectServer(server)
      return
    }

    const sameEndpoint = existing.url === server.url && existing.type === server.type
    // Pure metadata edit (rename): the row patch above already applied — no need
    // to churn the healthy client. Credentials-only edits opt back in via
    // `forceRedial`, so the new bearer/OAuth value doesn't sit unused in mcp_secrets.
    if (sameEndpoint && !options?.forceRedial) {
      return
    }
    // Chain onto an in-flight initial connect so a credentials write doesn't get
    // stranded behind a connect that read the old credentials at its start.
    const inFlightConnect = connectsInFlight.current.get(server.id)
    if (inFlightConnect && sameEndpoint) {
      await inFlightConnect
    }
    // A reconnect already running dialed the old route or credentials, and reconnectServer would
    // join it; let it settle so the redial uses the new ones.
    if (options?.forceRedial) {
      await reconnectsInFlight.current.get(server.id)
    }
    await reconnectServer(server.id)
  }

  /** Open a fresh connection for `serverId`, committing it only if the server is
   *  still enabled by the time the connect resolves; otherwise close the orphan.
   *  Idempotent + coalesced: concurrent calls for the same server share one
   *  in-flight promise so a drop can't trigger a reconnect storm. */
  const reconnectServer = (serverId: string): Promise<MCPClient | null> => {
    const inFlight = reconnectsInFlight.current.get(serverId)
    if (inFlight) {
      return inFlight
    }

    const server = serversRef.current.find((s) => s.id === serverId)
    if (!server || !server.enabled) {
      return Promise.resolve(null)
    }

    const attempt = startAttempt(serverId)
    // A first connect still running is superseded: stop handing it to sends.
    connectsInFlight.current.delete(serverId)
    const promise = (async (): Promise<MCPClient | null> => {
      // Tear down the stale connection before opening a new one.
      disconnectServer(serverId)

      try {
        const client = await connectWithDeadline(server)

        // The server may have been removed/disabled, or reconnected again, while
        // we were connecting — close the orphan rather than caching it.
        if (!canCommit(serverId, attempt)) {
          closeClient(client)
          return null
        }

        cacheClient(serverId, client)
        commitServers((prev) =>
          prev.map((s) => (s.id === serverId ? { ...s, client, isConnected: true, error: null } : s)),
        )
        return client
      } catch (err) {
        console.error('Failed to reconnect MCP server:', server.name, err)
        // Skip committing an error onto a server that was removed/disabled or
        // superseded mid-reconnect.
        if (!canCommit(serverId, attempt)) {
          return null
        }
        commitServers((prev) =>
          prev.map((s) => (s.id === serverId ? { ...s, client: null, isConnected: false, error: err as Error } : s)),
        )
        return null
      }
    })()

    reconnectsInFlight.current.set(serverId, promise)
    return promise.finally(() => {
      // A connect may already have dropped this entry, and a newer reconnect
      // may own the slot by now.
      if (reconnectsInFlight.current.get(serverId) === promise) {
        reconnectsInFlight.current.delete(serverId)
      }
    })
  }

  /** A connect already running read the credentials as they were when it started, so joining
   *  it would keep the old token. Let it settle, then reconnect; a connect that starts after
   *  this call has the new credentials and may be joined. */
  const redialServer = async (serverId: string): Promise<MCPClient | null> => {
    await reconnectsInFlight.current.get(serverId)
    await connectsInFlight.current.get(serverId)
    return reconnectServer(serverId)
  }

  const reconnectClient: ReconnectClient = (client, error) => {
    const serverId = clientToServerId.current.get(client)
    if (!serverId) {
      return Promise.resolve(null)
    }
    // Already replaced (another send's retry, or a disable and re-enable, got
    // there first): join that connect, or take its result, instead of redialing.
    if (clientRefs.current.get(serverId) !== client) {
      return (
        reconnectsInFlight.current.get(serverId) ??
        connectsInFlight.current.get(serverId) ??
        Promise.resolve(clientRefs.current.get(serverId) ?? null)
      )
    }
    if (error) {
      commitServers((prev) =>
        prev.map((s) => (s.id === serverId ? { ...s, client: null, isConnected: false, error } : s)),
      )
    }
    return reconnectServer(serverId)
  }

  // Use ref to always get current servers, avoiding stale closures
  const getEnabledClients = (): NamedMCPClient[] =>
    serversRef.current.flatMap((server): NamedMCPClient[] => {
      if (!server.enabled) {
        return []
      }
      const identity = { id: server.id, name: server.name, url: server.url }
      // An in-flight reconnect wins over the row's client, which it has already
      // closed even when the row still reads as connected. A first connect has
      // no client yet either.
      const connecting = reconnectsInFlight.current.get(server.id) ?? connectsInFlight.current.get(server.id)
      if (connecting) {
        return [{ ...identity, client: null, connecting }]
      }
      return server.isConnected && server.client ? [{ ...identity, client: server.client }] : []
    })

  // Cleanup on unmount
  useEffect(() => {
    const clientsRef = clientRefs
    return () => {
      const clients = clientsRef.current
      clients.forEach((client, serverId) => {
        if (client?.close) {
          try {
            client.close()
          } catch (error) {
            console.error('Error closing MCP client:', serverId, error)
          }
        }
      })
      clients.clear()
    }
  }, [])

  return (
    <MCPContext.Provider
      value={{
        servers,
        getEnabledClients,
        getServers: () => serversRef.current,
        reconnectServer,
        redialServer,
        reconnectClient,
        addServer,
        removeServer,
        updateServer,
      }}
    >
      {children}
    </MCPContext.Provider>
  )
}

/**
 * The provider's `redialServer`, or undefined outside an `MCPProvider`: for code that
 * changes a server's credential and must redial it, but also renders where no servers run.
 */
export const useMcpRedialServer = (): MCPContextType['redialServer'] | undefined => useContext(MCPContext)?.redialServer

export const useMCP = () => {
  const context = useContext(MCPContext)
  if (!context) {
    throw new Error('useMCP must be used within an MCPProvider')
  }
  return context
}

// Export the MCPClient + ReconnectClient + NamedMCPClient types for use in other files
export type { MCPClient, NamedMCPClient, ReconnectClient }
