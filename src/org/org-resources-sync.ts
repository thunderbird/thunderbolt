/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { orgPoliciesTable, orgSkillsTable } from '@/db/tables'
import { HttpError, isFetchNetworkError, type HttpClient } from '@/lib/http'
import { orgPolicyKeys, serializeOrgPolicy } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'

/** Every local-only table filled from `GET /v1/org/resources`. */
const orgResourceTables = [orgPoliciesTable, orgSkillsTable]

/**
 * What a refresh did: wrote the reply (`stored`), emptied the tables on a 401 (`cleared`), kept
 * them on any other failure (`kept`), or wrote nothing because it was cancelled (`aborted`): a
 * newer refresh replaced it, or nothing observes it any more.
 */
export type OrgResourcesSyncResult = 'stored' | 'cleared' | 'kept' | 'aborted'

/** Delete every row from each org resource table; run inside a transaction so readers never see a partial wipe. */
const deleteOrgResources = async (db: Pick<AnyDrizzleDatabase, 'delete'>) => {
  for (const table of orgResourceTables) {
    await db.delete(table)
  }
}

/** Empty every org resource table. */
export const clearOrgResources = (db: AnyDrizzleDatabase) => db.transaction(deleteOrgResources)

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
    return 'aborted'
  }
  if (reply.kind === 'unauthenticated') {
    await clearOrgResources(db)
    return 'cleared'
  }
  if (reply.kind === 'error') {
    return 'kept'
  }
  // An older backend sends no `skills`.
  const { policies, skills = [] } = reply.data
  const rows = {
    // An older backend may not send a newer client's policy; its row stays absent and reads as the default.
    policies: orgPolicyKeys
      .filter((key) => policies[key] !== undefined)
      .map((key) => ({ id: key, value: serializeOrgPolicy(key, policies[key]) })),
    skills,
  }
  const stored = await db.transaction(async (tx) => {
    if (signal.aborted) {
      return false
    }
    await deleteOrgResources(tx)
    // Drizzle refuses an insert with no rows, so each table is written only when it has some.
    if (rows.policies.length > 0) {
      await tx.insert(orgPoliciesTable).values(rows.policies)
    }
    if (rows.skills.length > 0) {
      await tx.insert(orgSkillsTable).values(rows.skills)
    }
    return true
  })
  return stored ? 'stored' : 'aborted'
}
