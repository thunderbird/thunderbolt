/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import { getRemoteMcpServers } from '@/dal'
import { useMCP } from '@/lib/mcp-provider'
import type { MCPTransportType } from '@/lib/mcp-transport'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useEffect, useEffectEvent } from 'react'

/** Map a stored MCP server `type` to the remote transport the provider connects.
 *  `getRemoteMcpServers` filters to http/sse/iroh, so anything else defaults to http. */
const toTransportType = (type: string | null): MCPTransportType => (type === 'sse' || type === 'iroh' ? type : 'http')

type DbMcpServer = Awaited<ReturnType<typeof getRemoteMcpServers>>[number]
type McpSyncTarget = Pick<ReturnType<typeof useMCP>, 'servers' | 'addServer' | 'removeServer' | 'updateServer'>
type ProviderServer = Parameters<McpSyncTarget['addServer']>[0]

const toProviderServer = (dbServer: DbMcpServer): ProviderServer => ({
  id: dbServer.id,
  name: dbServer.name ?? '',
  url: dbServer.url ?? '',
  type: toTransportType(dbServer.type),
  enabled: dbServer.enabled === 1,
})

/**
 * Reconciles the provider with a DB snapshot: adds missing rows, removes rows the DB no longer has, and patches rows
 * whose name, url, type or enabled diverged (`updateServer` redials an enabled server so a new URL or transport takes
 * effect). Missing rows are all registered before any of them connects, so a send waits on every connect instead of
 * missing a server still queued behind a slow one.
 */
export const reconcileMcpServers = async (
  dbServers: readonly DbMcpServer[],
  { servers, addServer, removeServer, updateServer }: McpSyncTarget,
): Promise<void> => {
  const providerServerIds = new Set(servers.map((s) => s.id))
  await Promise.all(
    dbServers
      .filter((dbServer) => !providerServerIds.has(dbServer.id))
      .map((dbServer) => addServer(toProviderServer(dbServer))),
  )

  const dbServerIds = new Set(dbServers.map((s) => s.id))
  for (const providerServer of servers) {
    if (!dbServerIds.has(providerServer.id)) {
      removeServer(providerServer.id)
    }
  }

  for (const dbServer of dbServers) {
    const providerServer = servers.find((s) => s.id === dbServer.id)
    if (!providerServer) {
      continue
    }
    const next = toProviderServer(dbServer)
    if (
      providerServer.name !== next.name ||
      providerServer.url !== next.url ||
      providerServer.type !== next.type ||
      providerServer.enabled !== next.enabled
    ) {
      updateServer(next)
    }
  }
}

export const useMcpSync = () => {
  const db = useDatabase()
  const mcp = useMCP()

  const { data: dbServers = [] } = useQuery({
    queryKey: ['mcp-servers'],
    query: toCompilableQuery(getRemoteMcpServers(db)),
  })

  // Wrapped in `useEffectEvent` so the effect below depends only on `dbServers`
  // — otherwise the provider callbacks (which are re-created every render) and
  // `servers` (which changes as reconcile itself commits) would re-fire the
  // effect on every provider render and race against the async `updateServer`
  // it just kicked off.
  const reconcile = useEffectEvent(() => reconcileMcpServers(dbServers, mcp))

  useEffect(() => {
    reconcile()
    // Effect Events don't get listed in deps; only DB changes trigger a reconcile.
  }, [dbServers])

  return { servers: mcp.servers, dbServers }
}
