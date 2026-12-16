/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQueries } from '@tanstack/react-query'
import type { StatusState } from '@/components/status-indicator'
import type { ProviderDefinition } from '@/providers/registry'
import type {
  OrgAdminCreatableProviderType,
  OrgConnectionStops,
  OrgMcpServer,
  OrgProviderConnection,
  RemovedOrgConnection,
} from '@shared/org-connections'
import { useAdminApi } from '../../api/use-admin-api'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { type ConnectionItem, parseConnectionItemId } from './org-connection-ids'
import { orgMcpServerTestQuery, orgMcpServerTestStatus } from './org-mcp-server-test'
import { findCreatableDefinition } from './org-provider-definitions'
import { useAdminOrgMcpServers } from './use-admin-org-mcp-servers'
import { useAdminOrgProviderConnections } from './use-admin-org-provider-connections'

/** The open panel. A connection whose provider admins can't create has no form (no `definition`). */
export type OrgConnectionsPanel =
  | { kind: 'picker' }
  | { kind: 'new-mcp' }
  | {
      kind: 'provider'
      definition: ProviderDefinition<OrgAdminCreatableProviderType> | undefined
      connection?: OrgProviderConnection
    }
  | { kind: 'mcp'; server: OrgMcpServer }
  | { kind: 'add-back'; removed: RemovedOrgConnection }

/** The panel `item` opens, once its row is listed. */
const toPanel = (
  item: ConnectionItem | null,
  connections: OrgProviderConnection[],
  servers: OrgMcpServer[],
  removedConnections: RemovedOrgConnection[],
): OrgConnectionsPanel | null => {
  if (item?.kind === 'picker' || item?.kind === 'new-mcp') {
    return { kind: item.kind }
  }
  if (item?.kind === 'new-provider') {
    const definition = findCreatableDefinition(item.provider)
    return definition ? { kind: 'provider', definition } : null
  }
  if (item?.kind === 'provider') {
    const connection = connections.find(({ id }) => id === item.id)
    return connection
      ? { kind: 'provider', definition: findCreatableDefinition(connection.provider), connection }
      : null
  }
  if (item?.kind === 'add-back') {
    const removed = removedConnections.find(({ id }) => id === item.id)
    return removed ? { kind: 'add-back', removed } : null
  }
  const server = item?.kind === 'mcp' ? servers.find(({ id }) => id === item.id) : undefined
  return server ? { kind: 'mcp', server } : null
}

/** What the remove confirm says of the row `item` names: its name, kind, whether it has a key and what stops. */
export type RemovingRow = { name: string; kind: 'provider' | 'mcp'; hasKey: boolean; stops?: OrgConnectionStops }

const removingRow = (
  item: ConnectionItem | null,
  connections: OrgProviderConnection[],
  servers: OrgMcpServer[],
): RemovingRow | null => {
  if (item?.kind === 'provider') {
    const connection = connections.find(({ id }) => id === item.id)
    return connection
      ? { name: connection.name, kind: 'provider', hasKey: connection.credential.set, stops: connection.stops }
      : null
  }
  const server = item?.kind === 'mcp' ? servers.find(({ id }) => id === item.id) : undefined
  return server ? { name: server.name, kind: 'mcp', hasKey: server.credential.set } : null
}

/**
 * The Connections page: both lists, the open panel, and removing either kind. The selection id
 * names its kind (`provider:<id>`, `mcp:<id>`, `new-provider-<type>`, `new-mcp`, or `new` for the
 * picker), so a link to either kind opens it.
 */
export const useOrgConnectionsPageState = () => {
  const page = useResourcePageState()
  const providers = useAdminOrgProviderConnections()
  const servers = useAdminOrgMcpServers()
  const api = useAdminApi()
  // Each row reads its server's last test without running one: only the panel dials a server.
  const serverTests = useQueries({
    queries: servers.items.map((server) => ({ ...orgMcpServerTestQuery(api, server), enabled: false })),
  })
  const serverStatus = (id: string): StatusState => {
    const index = servers.items.findIndex((server) => server.id === id)
    return index === -1 ? 'neutral' : orgMcpServerTestStatus(serverTests[index])
  }

  const panel = toPanel(
    page.selectedId ? parseConnectionItemId(page.selectedId) : null,
    providers.items,
    servers.items,
    providers.removedItems,
  )

  const removing = removingRow(
    page.removeId ? parseConnectionItemId(page.removeId) : null,
    providers.items,
    servers.items,
  )

  /** Remove the connection or server `itemId` names; the confirm dialog closes its panel. */
  const remove = async (itemId: string) => {
    const target = parseConnectionItemId(itemId)
    if (target?.kind === 'provider') {
      await providers.remove(target.id)
    }
    if (target?.kind === 'mcp') {
      await servers.remove(target.id)
    }
  }

  return { page, providers, servers, serverStatus, panel, removing, remove }
}
