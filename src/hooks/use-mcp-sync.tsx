/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import { getRemoteMcpServers } from '@/dal'
import { type getOrgMcpServers, useOrgMcpServerRows } from '@/dal/org-mcp-servers'
import { useMCP, type MCPServerConnection } from '@/lib/mcp-provider'
import type { MCPTransportType } from '@/lib/mcp-transport'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useEffect, useEffectEvent, useRef } from 'react'

/** Map a stored MCP server `type` to the remote transport the provider connects.
 *  `getRemoteMcpServers` filters to http/sse/iroh, so anything else defaults to http. */
const toTransportType = (type: string | null): MCPTransportType => (type === 'sse' || type === 'iroh' ? type : 'http')

type DesiredServer = Pick<MCPServerConnection, 'id' | 'name' | 'url' | 'type' | 'enabled' | 'org'>

type MemberRow = Awaited<ReturnType<typeof getRemoteMcpServers>>[number]
type OrgRow = Awaited<ReturnType<typeof getOrgMcpServers>>[number]

const toMemberServers = (memberRows: MemberRow[]): DesiredServer[] =>
  memberRows.map((row) => ({
    id: row.id,
    name: row.name ?? '',
    url: row.url ?? '',
    type: toTransportType(row.type),
    enabled: row.enabled === 1,
  }))

const toOrgServers = (orgRows: OrgRow[]): DesiredServer[] =>
  orgRows.map((row) => ({
    id: row.id,
    name: row.name,
    url: row.url,
    type: toTransportType(row.type),
    enabled: true,
    org: { viaProxy: row.viaProxy === 1 },
  }))

/**
 * The member's own servers and the org's, as the provider should hold them, or null until both
 * tables have loaded: reconciling one alone would remove every server of the other. Org servers
 * are always on.
 */
export const toDesiredServers = (
  memberRows: MemberRow[] | undefined,
  orgRows: OrgRow[] | undefined,
): DesiredServer[] | null => (memberRows && orgRows ? [...toMemberServers(memberRows), ...toOrgServers(orgRows)] : null)

const noOrgServers: OrgRow[] = []

export const useMcpSync = () => {
  const db = useDatabase()
  const { servers, getServers, addServer, removeServer, updateServer } = useMCP()

  const { data: dbServers } = useQuery({
    queryKey: ['mcp-servers'],
    query: toCompilableQuery(getRemoteMcpServers(db)),
  })
  const orgQuery = useOrgMcpServerRows()
  // A failed read of the org table must not hold back the member's own servers.
  const orgServers = orgQuery.isError ? noOrgServers : orgQuery.data

  // Reconciles run one at a time, the next on the newest snapshot (`pending`). A run
  // awaits each connect, so one started meanwhile would act on a list that misses
  // the servers the first is still adding.
  const pending = useRef<DesiredServer[] | null>(null)
  const isReconciling = useRef(false)

  // Reconcile the provider from one merged snapshot of both tables: add missing
  // rows, remove rows neither table has, and patch rows that diverged. Wrapped in
  // `useEffectEvent` so the effect below depends only on the query results —
  // otherwise the provider callbacks (which are re-created every render) and
  // `servers` (which changes as reconcile itself commits) would re-fire the
  // effect on every provider render and race against the async `updateServer`
  // it just kicked off. Each step reads the provider's servers as of now (`getServers`),
  // not the last render's: a run follows one that may have just added servers React
  // hasn't rendered yet.
  const reconcile = useEffectEvent(async (desired: DesiredServer[]) => {
    for (const server of desired) {
      if (!getServers().some((s) => s.id === server.id)) {
        await addServer(server)
      }
    }

    const desiredIds = new Set(desired.map((s) => s.id))
    for (const providerServer of getServers()) {
      if (!desiredIds.has(providerServer.id)) {
        removeServer(providerServer.id)
      }
    }

    // `updateServer` redials when enabled so a URL or transport change actually
    // takes effect. An org server whose key was added or cleared keeps its URL,
    // so a `viaProxy` flip forces the redial onto the new route.
    const current = getServers()
    for (const next of desired) {
      const providerServer = current.find((s) => s.id === next.id)
      if (!providerServer) {
        continue
      }
      const routeChanged = providerServer.org?.viaProxy !== next.org?.viaProxy
      if (
        providerServer.name !== next.name ||
        providerServer.url !== next.url ||
        providerServer.type !== next.type ||
        providerServer.enabled !== next.enabled ||
        routeChanged
      ) {
        updateServer(next, { forceRedial: routeChanged })
      }
    }
  })

  /** Reconcile the newest snapshot until none is waiting. */
  const drain = useEffectEvent(async () => {
    isReconciling.current = true
    try {
      while (pending.current) {
        const next = pending.current
        pending.current = null
        await reconcile(next)
      }
    } finally {
      isReconciling.current = false
    }
  })

  useEffect(() => {
    const desired = toDesiredServers(dbServers, orgServers)
    if (!desired) {
      return
    }
    pending.current = desired
    if (!isReconciling.current) {
      void drain()
    }
    // Effect Events don't get listed in deps; only DB changes trigger a reconcile.
  }, [dbServers, orgServers])

  return { servers, dbServers: dbServers ?? [] }
}
