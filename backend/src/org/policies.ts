/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgPolicy, organization } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import {
  orgPolicyKeys,
  type OrgPolicyValues,
  resolveOrgPolicies,
  serializeOrgPolicy,
  setOrgPolicy,
} from '@shared/org-policies'
import { eq } from 'drizzle-orm'

/** The current org's policies, each missing or unreadable row read as its default. */
export const getOrgPolicies = async (database: Pick<QueryableDatabase, 'select'>): Promise<OrgPolicyValues> =>
  resolveOrgPolicies(
    await database
      .select({ key: orgPolicy.key, value: orgPolicy.value })
      .from(orgPolicy)
      .where(eq(orgPolicy.orgId, getCurrentOrganizationId())),
  )

/**
 * Apply an admin's policy changes in one transaction. Only keys whose value changes are written,
 * each with one `org_policy.updated` event, so a change to nothing records nothing. Returns the
 * policies as they now read. The org row is locked first, so concurrent changes run one after the
 * other and each event's `from` is what the previous one left (a policy with no row yet has nothing
 * of its own to lock).
 */
export const updateOrgPolicies = (database: typeof DbType, patch: Partial<OrgPolicyValues>, actorId: string) =>
  database.transaction(async (tx) => {
    const orgId = getCurrentOrganizationId()
    await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, orgId)).for('update')
    const current = await getOrgPolicies(tx)
    const updated = { ...current }
    for (const key of orgPolicyKeys) {
      const value = patch[key]
      if (value === undefined || value === current[key]) {
        continue
      }
      const row = { value: serializeOrgPolicy(key, value), updatedBy: actorId, updatedAt: new Date() }
      await tx
        .insert(orgPolicy)
        .values({ orgId, key, ...row })
        .onConflictDoUpdate({ target: [orgPolicy.orgId, orgPolicy.key], set: row })
      await insertAuditEvent(tx, {
        action: 'org_policy.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_policy', id: key },
        changes: { value: { from: current[key], to: value } },
      })
      setOrgPolicy(updated, key, value)
    }
    return updated
  })
