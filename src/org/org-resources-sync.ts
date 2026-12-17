/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { orgAgentsTable, orgMcpServersTable, orgPoliciesTable, orgSkillsTable } from '@/db/tables'
import { disposeAdapter } from '@/acp/adapter-cache'
import { clearAcpSessionIdsForAgent } from '@/dal/chat-threads'
import { orgRowToAgent } from '@/dal/org-agents'
import { HttpError, isFetchNetworkError, type HttpClient } from '@/lib/http'
import type { Agent } from '@/types/acp'
import { orgPolicyKeys, serializeOrgPolicy } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'

/** Every local-only table filled from `GET /v1/org/resources`. */
const orgResourceTables = [orgPoliciesTable, orgMcpServersTable, orgSkillsTable, orgAgentsTable]

/**
 * What a refresh did: wrote the reply (`stored`), emptied the tables on a 401 (`cleared`), kept
 * them on any other failure (`kept`), or wrote nothing because it was cancelled (`aborted`): a
 * newer refresh replaced it, or nothing observes it any more.
 */
export type OrgResourcesSyncStatus = 'stored' | 'cleared' | 'kept' | 'aborted'

/**
 * The refresh's status, and the org agents still listed whose URL or category changed: their threads'
 * ACP sessions were dropped and their adapters disposed, and the caller applies each to the open
 * chats, as discovery does for system agents.
 */
export type OrgResourcesSyncResult = { status: OrgResourcesSyncStatus; wireIdentityChangedAgents: Agent[] }

type OrgAgentRow = typeof orgAgentsTable.$inferSelect

/**
 * The agents in both sets of rows whose URL or category changed, as they now read. An agent the
 * reply no longer gives is left out, as discovery leaves a removed system agent: turning an agent
 * off for a minute, or a member briefly leaving a group, must not end its chats' sessions on every
 * device, and the missing row already refuses a connect. Its adapter is still disposed, see
 * `removedOrgAgentIds`.
 */
const changedOrgAgents = (before: OrgAgentRow[], after: OrgAgentRow[]): Agent[] => {
  const previous = new Map(before.map((row) => [row.id, row]))
  return after.flatMap((row) => {
    const old = previous.get(row.id)
    return old && (old.url !== row.url || old.category !== row.category) ? [orgRowToAgent(row)] : []
  })
}

/** The ids of the agents in `before` that `after` no longer lists. */
const removedOrgAgentIds = (before: OrgAgentRow[], after: OrgAgentRow[]): string[] => {
  const kept = new Set(after.map((row) => row.id))
  return before.filter((row) => !kept.has(row.id)).map((row) => row.id)
}

const withoutAgentChanges = (status: OrgResourcesSyncStatus): OrgResourcesSyncResult => ({
  status,
  wireIdentityChangedAgents: [],
})

/** Delete every row from each org resource table; run inside a transaction so readers never see a partial wipe. */
const deleteOrgResources = async (db: Pick<AnyDrizzleDatabase, 'delete'>) => {
  for (const table of orgResourceTables) {
    await db.delete(table)
  }
}

/**
 * Empty every org resource table and dispose the org agents' adapters, so no warm socket outlives
 * the session. `chat_threads` is synced, so sign-out and a 401 leave the threads' ACP sessions
 * alone: another device still signed in may be using them, and an agent missing from the local
 * table is refused at connect anyway.
 */
export const clearOrgResources = async (db: AnyDrizzleDatabase) => {
  const agentIds = await db.transaction(async (tx) => {
    const rows = await tx.select({ id: orgAgentsTable.id }).from(orgAgentsTable)
    await deleteOrgResources(tx)
    return rows.map((row) => row.id)
  })
  await Promise.all(agentIds.map((agentId) => disposeAdapter(agentId)))
}

/**
 * Replace the org tables with a fetched reply in one transaction. Org agents still listed whose URL
 * or category changed lose their threads' ACP sessions in the same transaction and their adapters
 * after it; agents no longer listed lose only their adapters, so no revoked agent keeps a warm
 * socket. `isCancelled` is checked inside the transaction, before anything is written; a cancelled
 * replace returns null.
 */
const replaceOrgResources = async (
  db: AnyDrizzleDatabase,
  write: (tx: AnyDrizzleDatabase) => Promise<void>,
  isCancelled: () => boolean,
): Promise<Agent[] | null> => {
  const result = await db.transaction(async (tx) => {
    if (isCancelled()) {
      return null
    }
    const before = await tx.select().from(orgAgentsTable)
    await deleteOrgResources(tx)
    await write(tx)
    const after = await tx.select().from(orgAgentsTable)
    const agents = changedOrgAgents(before, after)
    for (const agent of agents) {
      await clearAcpSessionIdsForAgent(tx, agent.id)
    }
    return { agents, removedIds: removedOrgAgentIds(before, after) }
  })
  if (!result) {
    return null
  }
  const disposedIds = [...result.agents.map((agent) => agent.id), ...result.removedIds]
  await Promise.all(disposedIds.map((agentId) => disposeAdapter(agentId)))
  return result.agents
}

type ResourcesFetch = { kind: 'ok'; data: OrgResourcesResponse } | { kind: 'unauthenticated' } | { kind: 'error' }

/** Fetch the org resources payload; request failures map to a result instead of throwing. */
const fetchOrgResources = async (http: HttpClient, signal: AbortSignal): Promise<ResourcesFetch> => {
  try {
    return { kind: 'ok', data: await http.get('org/resources', { signal }).json<OrgResourcesResponse>() }
  } catch (error) {
    if (error instanceof HttpError && error.response.status === 401) {
      return { kind: 'unauthenticated' }
    }
    // Only a failed request keeps the cache; a reply that won't parse, or a bug, must surface.
    const isRequestFailure =
      error instanceof HttpError ||
      error instanceof DOMException ||
      (error instanceof TypeError && isFetchNetworkError(error))
    if (!isRequestFailure) {
      throw error
    }
    if (!signal.aborted) {
      console.warn('Org resources refresh failed; keeping the cached ones', error)
    }
    return { kind: 'error' }
  }
}

const toBit = (value: boolean) => (value ? 1 : 0)

/**
 * Copy what the org gives the signed-in member into the local-only org tables, replacing their
 * contents in one transaction. A 401 empties them; a failed request (network or HTTP status) keeps
 * them; anything else throws. `signal` is
 * checked again once the reply is in, and again inside the transaction, so a late reply for the
 * previous user (or for the anonymous session before sign-in) never overwrites the current user's
 * rows, nor brings back rows a sign-out cleared.
 */
export const fetchAndStoreOrgResources = async (
  db: AnyDrizzleDatabase,
  http: HttpClient,
  signal: AbortSignal,
): Promise<OrgResourcesSyncResult> => {
  const reply = await fetchOrgResources(http, signal)
  if (signal.aborted) {
    return withoutAgentChanges('aborted')
  }
  if (reply.kind === 'unauthenticated') {
    await clearOrgResources(db)
    return withoutAgentChanges('cleared')
  }
  if (reply.kind === 'error') {
    return withoutAgentChanges('kept')
  }
  // An older backend sends no `mcpServers`, `skills` or `agents`.
  const { policies, mcpServers = [], skills = [], agents = [] } = reply.data
  const rows = {
    // An older backend may not send a newer client's policy; its row stays absent and reads as the default.
    policies: orgPolicyKeys
      .filter((key) => policies[key] !== undefined)
      .map((key) => ({ id: key, value: serializeOrgPolicy(key, policies[key]) })),
    mcpServers: mcpServers.map(({ viaProxy, ...server }) => ({ ...server, viaProxy: toBit(viaProxy) })),
    skills,
    agents,
  }
  const changed = await replaceOrgResources(
    db,
    async (tx) => {
      // Drizzle refuses an insert with no rows, so each table is written only when it has some.
      const writes = [
        [orgPoliciesTable, rows.policies],
        [orgMcpServersTable, rows.mcpServers],
        [orgSkillsTable, rows.skills],
        [orgAgentsTable, rows.agents],
      ] as const
      for (const [table, values] of writes) {
        if (values.length > 0) {
          await tx.insert(table).values(values)
        }
      }
    },
    () => signal.aborted,
  )
  return changed ? { status: 'stored', wireIdentityChangedAgents: changed } : withoutAgentChanges('aborted')
}
