/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useOrgMcpServerRows } from '@/dal/org-mcp-servers'
import { useMemo } from 'react'
import type { ConnectionsListServer } from './connections-list'

/**
 * The org's MCP servers as list rows, always on, and whether they have loaded. Reads the same
 * query as `useMcpSync`, so both see the same rows.
 */
export const useOrgMcpServers = () => {
  const { data, isSuccess, isError } = useOrgMcpServerRows()
  const servers = useMemo<ConnectionsListServer[]>(
    () => (data ?? []).map(({ id, name, type, url }) => ({ id, name, type, url, enabled: 1 })),
    [data],
  )
  // A failed read lists none, as `useMcpSync` treats it, rather than holding the empty state back for good.
  return { servers, isReady: isSuccess || isError }
}
