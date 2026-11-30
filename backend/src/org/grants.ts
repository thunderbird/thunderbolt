/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { identityConnection, localGroup, orgResourceGrant, scimGroup } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { OrgAgentGrant, OrgAgentGrantTarget } from '@shared/org-agents'
import { APIError } from 'better-auth'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'

/*
 * Group grants of org agents. A grant is hard-deleted and each change writes its own audit event,
 * so the log keeps the history. A grant on a removed agent stays and is inert: every read joins
 * live agents.
 */

type GrantRow = typeof orgResourceGrant.$inferSelect

/** A target's identity, for de-duplicating and diffing sets of targets. */
const targetKey = (target: OrgAgentGrantTarget) =>
  'localGroupId' in target
    ? `local:${target.localGroupId}`
    : `scim:${target.identityConnectionId}:${target.scimGroupId}`

const rowKey = (row: GrantRow) =>
  row.localGroupId !== null ? `local:${row.localGroupId}` : `scim:${row.identityConnectionId}:${row.scimGroupId}`

/** The grants of each agent in `agentIds`, local and SCIM, labelled with the group's name. */
export const listAgentGrants = async (
  database: QueryableDatabase,
  agentIds: string[],
): Promise<Map<string, OrgAgentGrant[]>> => {
  const grants = new Map<string, OrgAgentGrant[]>(agentIds.map((id) => [id, []]))
  if (agentIds.length === 0) {
    return grants
  }
  const rows = await database
    .select({
      id: orgResourceGrant.id,
      agentId: orgResourceGrant.resourceId,
      localGroupId: orgResourceGrant.localGroupId,
      localGroupName: localGroup.name,
      connectionId: orgResourceGrant.identityConnectionId,
      scimGroupId: orgResourceGrant.scimGroupId,
      displayName: scimGroup.displayName,
    })
    .from(orgResourceGrant)
    .leftJoin(localGroup, eq(localGroup.id, orgResourceGrant.localGroupId))
    .leftJoin(scimGroup, eq(scimGroup.id, orgResourceGrant.scimGroupId))
    .where(
      and(
        eq(orgResourceGrant.orgId, getCurrentOrganizationId()),
        eq(orgResourceGrant.resourceType, 'agent'),
        inArray(orgResourceGrant.resourceId, agentIds),
      ),
    )
    .orderBy(orgResourceGrant.createdAt, localGroup.name, scimGroup.displayName, orgResourceGrant.id)
  for (const row of rows) {
    grants.get(row.agentId)?.push({ id: row.id, target: toGrantTarget(row) })
  }
  return grants
}

type GrantTargetRow = {
  localGroupId: string | null
  localGroupName: string | null
  connectionId: string | null
  scimGroupId: string | null
  displayName: string | null
}

/** A grant row's target, in the shape role mappings use. */
export const toGrantTarget = (row: GrantTargetRow): OrgAgentGrant['target'] =>
  row.localGroupId !== null
    ? { kind: 'local_group', groupId: row.localGroupId, name: row.localGroupName ?? '' }
    : {
        kind: 'scim_group',
        connectionId: row.connectionId!,
        scimGroupId: row.scimGroupId!,
        displayName: row.displayName,
      }

/** A local group of the current org, or a 404 `GROUP_NOT_FOUND`. */
const assertLocalGroup = async (database: QueryableDatabase, groupId: string) => {
  const [group] = await database
    .select({ id: localGroup.id })
    .from(localGroup)
    .where(and(eq(localGroup.id, groupId), eq(localGroup.orgId, getCurrentOrganizationId())))
  if (!group) {
    throw new APIError('NOT_FOUND', { message: 'Group not found', code: 'GROUP_NOT_FOUND' })
  }
}

/** A SCIM group on a connection whose SCIM side is active, or a 404 `SCIM_GROUP_NOT_FOUND`. */
const assertScimGroup = async (database: QueryableDatabase, identityConnectionId: string, scimGroupId: string) => {
  const [connection] = await database
    .select({ scimConnectionId: identityConnection.scimConnectionId })
    .from(identityConnection)
    .where(
      and(
        eq(identityConnection.id, identityConnectionId),
        eq(identityConnection.orgId, getCurrentOrganizationId()),
        eq(identityConnection.status, 'active'),
        isNotNull(identityConnection.scimConnectionId),
      ),
    )
  const [group] = connection
    ? await database
        .select({ id: scimGroup.id })
        .from(scimGroup)
        .where(and(eq(scimGroup.id, scimGroupId), eq(scimGroup.connectionId, connection.scimConnectionId!)))
    : []
  if (!group) {
    throw new APIError('NOT_FOUND', { message: 'SCIM group not found', code: 'SCIM_GROUP_NOT_FOUND' })
  }
}

const grantEventMetadata = (agentId: string, row: Pick<GrantRow, 'localGroupId' | 'scimGroupId'>) => ({
  resourceType: 'agent',
  resourceId: agentId,
  ...(row.localGroupId !== null ? { localGroupId: row.localGroupId } : { scimGroupId: row.scimGroupId }),
})

/**
 * Make `targets` the agent's full set of grants, inside the caller's transaction. Only added targets
 * are checked, so a kept grant whose connection was retired since never blocks a save. A removed
 * target is hard-deleted, and only rows the delete returned get a `.deleted` event, so a grant two
 * concurrent saves drop is reported once. A concurrent duplicate insert answers `ORG_GRANT_EXISTS`.
 */
export const replaceAgentGrants = async (
  tx: QueryableDatabase,
  { agentId, targets, actorId }: { agentId: string; targets: OrgAgentGrantTarget[]; actorId: string },
) => {
  const orgId = getCurrentOrganizationId()
  const wanted = new Map(targets.map((target) => [targetKey(target), target]))
  const current = await tx
    .select()
    .from(orgResourceGrant)
    .where(
      and(
        eq(orgResourceGrant.orgId, orgId),
        eq(orgResourceGrant.resourceType, 'agent'),
        eq(orgResourceGrant.resourceId, agentId),
      ),
    )
  const currentKeys = new Set(current.map(rowKey))
  const added = [...wanted].filter(([key]) => !currentKeys.has(key)).map(([, target]) => target)
  const removedIds = current.filter((row) => !wanted.has(rowKey(row))).map((row) => row.id)
  const actor = { type: 'user', id: actorId } as const

  for (const target of added) {
    if ('localGroupId' in target) {
      await assertLocalGroup(tx, target.localGroupId)
    } else {
      await assertScimGroup(tx, target.identityConnectionId, target.scimGroupId)
    }
  }
  for (const target of added) {
    const [row] = await tx
      .insert(orgResourceGrant)
      .values({
        id: crypto.randomUUID(),
        orgId,
        resourceType: 'agent',
        resourceId: agentId,
        createdBy: actorId,
        ...('localGroupId' in target
          ? { localGroupId: target.localGroupId }
          : { identityConnectionId: target.identityConnectionId, scimGroupId: target.scimGroupId }),
      })
      .returning()
    await insertAuditEvent(tx, {
      action: 'org_resource_grant.created',
      outcome: 'success',
      actor,
      target: { type: 'org_resource_grant', id: row.id },
      connectionId: row.identityConnectionId,
      metadata: grantEventMetadata(agentId, row),
    })
  }
  if (removedIds.length === 0) {
    return
  }
  const removed = await tx.delete(orgResourceGrant).where(inArray(orgResourceGrant.id, removedIds)).returning()
  for (const row of removed) {
    await insertAuditEvent(tx, {
      action: 'org_resource_grant.deleted',
      outcome: 'success',
      actor,
      target: { type: 'org_resource_grant', id: row.id },
      connectionId: row.identityConnectionId,
      metadata: grantEventMetadata(agentId, row),
    })
  }
}
