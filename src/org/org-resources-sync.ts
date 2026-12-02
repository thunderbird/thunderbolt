/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import {
  orgAgentsTable,
  orgDisabledCatalogModelsTable,
  orgMcpServersTable,
  orgModelsTable,
  orgPoliciesTable,
  orgSkillsTable,
} from '@/db/tables'
import { disposeAdapter } from '@/acp/adapter-cache'
import { clearAcpSessionIdsForAgent } from '@/dal/chat-threads'
import { orgRowToAgent } from '@/dal/org-agents'
import { HttpError, type HttpClient } from '@/lib/http'
import type { Agent } from '@/types/acp'
import { isOrgCreatableProvider } from '@shared/org-connections'
import { orgPolicyKeys, serializeOrgPolicy } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'

/** Every local-only table filled from `GET /v1/org/resources`. */
const orgResourceTables = [
  orgPoliciesTable,
  orgDisabledCatalogModelsTable,
  orgModelsTable,
  orgMcpServersTable,
  orgSkillsTable,
  orgAgentsTable,
]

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
 * device, and the missing row already refuses a connect.
 */
const changedOrgAgents = (before: OrgAgentRow[], after: OrgAgentRow[]): Agent[] => {
  const previous = new Map(before.map((row) => [row.id, row]))
  return after.flatMap((row) => {
    const old = previous.get(row.id)
    return old && (old.url !== row.url || old.category !== row.category) ? [orgRowToAgent(row)] : []
  })
}

const withoutAgentChanges = (status: OrgResourcesSyncStatus): OrgResourcesSyncResult => ({
  status,
  wireIdentityChangedAgents: [],
})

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
 * after it. `isCancelled` is checked inside the transaction, before
 * anything is written; a cancelled replace returns null.
 */
const replaceOrgResources = async (
  db: AnyDrizzleDatabase,
  write: (tx: AnyDrizzleDatabase) => Promise<void>,
  isCancelled: () => boolean,
): Promise<Agent[] | null> => {
  const changed = await db.transaction(async (tx) => {
    if (isCancelled()) {
      return null
    }
    const before = await tx.select().from(orgAgentsTable)
    await deleteOrgResources(tx)
    await write(tx)
    const agents = changedOrgAgents(before, await tx.select().from(orgAgentsTable))
    for (const agent of agents) {
      await clearAcpSessionIdsForAgent(tx, agent.id)
    }
    return agents
  })
  if (changed) {
    await Promise.all(changed.map((agent) => disposeAdapter(agent.id)))
  }
  return changed
}

type ResourcesFetch = { kind: 'ok'; data: OrgResourcesResponse } | { kind: 'unauthenticated' } | { kind: 'error' }

const fetchOrgResources = async (http: HttpClient, signal: AbortSignal): Promise<ResourcesFetch> => {
  try {
    return { kind: 'ok', data: await http.get('org/resources', { signal }).json<OrgResourcesResponse>() }
  } catch (error) {
    if (error instanceof HttpError && error.response.status === 401) {
      return { kind: 'unauthenticated' }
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
 * contents in one transaction. A 401 empties them; any other failure keeps them. `signal` is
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
  const { policies, disabledCatalogModels, models, mcpServers, skills, agents } = reply.data
  const rows = {
    // An older backend may not send a newer client's policy; its row stays absent and reads as the default.
    policies: orgPolicyKeys
      .filter((key) => policies[key] !== undefined)
      .map((key) => ({ id: key, value: serializeOrgPolicy(key, policies[key]) })),
    disabledCatalogModels: disabledCatalogModels.map((slug) => ({ id: slug })),
    // The member picks an org model as `org:<id>`.
    models: models.map(
      ({ id, provider, toolUsage, isConfidential, startWithReasoning, supportsParallelToolCalls, ...model }) => ({
        ...model,
        id: `org:${id}`,
        // A newer backend may send a provider this build doesn't know; it is stored as unknown.
        provider: provider && isOrgCreatableProvider(provider) ? provider : null,
        toolUsage: toBit(toolUsage),
        isConfidential: toBit(isConfidential),
        startWithReasoning: toBit(startWithReasoning),
        supportsParallelToolCalls: toBit(supportsParallelToolCalls),
      }),
    ),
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
        [orgDisabledCatalogModelsTable, rows.disabledCatalogModels],
        [orgModelsTable, rows.models],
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
