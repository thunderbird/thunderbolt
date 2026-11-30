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
import { HttpError, type HttpClient } from '@/lib/http'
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
export type OrgResourcesSyncResult = 'stored' | 'cleared' | 'kept' | 'aborted'

const deleteOrgResources = async (db: Pick<AnyDrizzleDatabase, 'delete'>) => {
  for (const table of orgResourceTables) {
    await db.delete(table)
  }
}

/** Empty every org resource table. */
export const clearOrgResources = (db: AnyDrizzleDatabase) => db.transaction(deleteOrgResources)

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
    return 'aborted'
  }
  if (reply.kind === 'unauthenticated') {
    await clearOrgResources(db)
    return 'cleared'
  }
  if (reply.kind === 'error') {
    return 'kept'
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
      ({ id, toolUsage, isConfidential, startWithReasoning, supportsParallelToolCalls, ...model }) => ({
        ...model,
        id: `org:${id}`,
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
  const stored = await db.transaction(async (tx) => {
    if (signal.aborted) {
      return false
    }
    await deleteOrgResources(tx)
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
    return true
  })
  return stored ? 'stored' : 'aborted'
}
