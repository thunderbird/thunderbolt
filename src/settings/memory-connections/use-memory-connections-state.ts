/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useCreateItem } from '@/components/create-item/context'
import { useDatabase } from '@/contexts'
import { getRemoteMcpServers } from '@/dal'
import { getDialedMcpClients } from '@/lib/mcp-client-identity'
import { useMCP } from '@/lib/mcp-provider'
import { getMemoryMcpProvider } from '@/memory/providers'
import { pickMemoryConnection, sameMemoryAddress, toMemoryConnections } from '@/memory/selection'
import { useMemoryProvidersUnavailable } from './use-memory-providers-unavailable'

/** Read shared connection records without creating a second MCP sync owner. */
export const useMemoryConnectionsState = () => {
  const db = useDatabase()
  const { openCreateItem } = useCreateItem()
  // Read during render, so a reconnect still in flight shows here only once the provider commits its result.
  const { getEnabledClients } = useMCP()
  const providersUnavailable = useMemoryProvidersUnavailable()
  const { data: servers = [], isLoading } = useQuery({
    queryKey: ['mcp-servers'],
    query: toCompilableQuery(getRemoteMcpServers(db)),
  })
  const memoryServers = servers.flatMap((server) => {
    const provider = getMemoryMcpProvider(server.url)
    if (!provider || !server.url) {
      return []
    }
    return [
      {
        id: server.id,
        url: server.url,
        createdAt: server.createdAt,
        enabled: server.enabled,
        providerId: provider.id,
        name: server.name || provider.name,
      },
    ]
  })
  const rows = toMemoryConnections(memoryServers, getDialedMcpClients(getEnabledClients()))
  // One card per address, showing the connection the chat uses for it.
  const connections = rows.filter(
    (row) => row === pickMemoryConnection(rows.filter(({ url }) => sameMemoryAddress(url, row.url))),
  )
  return {
    connections,
    isLoading,
    providersUnavailable,
    add: () => openCreateItem({ kind: 'connection', memoryOnly: true }),
    manage: (mcpServerId: string) => openCreateItem({ kind: 'connection', mcpServerId }),
  }
}
