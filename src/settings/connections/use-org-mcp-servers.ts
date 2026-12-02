/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useOrgMcpServerRows } from '@/dal/org-mcp-servers'
import { useMemo } from 'react'
import type { ConnectionsListServer } from './connections-list'

/** An org MCP server's list row. `viaProxy` routes it through the backend proxy, with the org's key. */
export type OrgConnectionsListServer = ConnectionsListServer & { viaProxy: boolean }

/**
 * The org's MCP servers as list rows, always on, and whether they have loaded. Reads the same
 * query as `useMcpSync`, so both see the same rows.
 */
export const useOrgMcpServers = () => {
  const { data, isSuccess, isError } = useOrgMcpServerRows()
  const servers = useMemo<OrgConnectionsListServer[]>(
    () =>
      (data ?? []).map(({ id, name, type, url, viaProxy }) => ({
        id,
        name,
        type,
        url,
        enabled: 1,
        viaProxy: viaProxy === 1,
      })),
    [data],
  )
  // A failed read lists none, as `useMcpSync` treats it, rather than holding the empty state back for good.
  return { servers, isReady: isSuccess || isError }
}
