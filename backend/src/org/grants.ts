/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import {
  identityConnection,
  localGroup,
  orgAgent,
  orgProviderConnection,
  orgResourceGrant,
  scimGroup,
} from '@/db/schema'
import { findGroup } from '@/identity/admin/groups'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type {
  ConnectionOrgAgentGrant,
  ConnectionOrgAgentGrantsQuery,
  GroupOrgAgentGrant,
  MemberOrgAgentAccess,
  OrgAgentGrant,
  LocalGroupAgentGrantsQuery,
  OrgAgentGrantTarget,
} from '@shared/org-agents'
import { APIError } from 'better-auth'
import { and, asc, eq, inArray, isNotNull, or, type SQL } from 'drizzle-orm'
import {
  isUsableDeploymentAgent,
  liveOrgAgentsWhere,
  liveProviderConnectionJoin,
  type MemberGroups,
  memberGrantTargetsWhere,
} from './access'

/*
 * Group grants of org agents. A grant is hard-deleted and each change writes its own audit event,
 * so the log keeps the history. A grant on a removed agent stays and is inert: every read joins
 * live agents.
 */

type GrantRow = typeof orgResourceGrant.$inferSelect

/** A SCIM group on a connection of the current org whose SCIM side is active, or a 404 `SCIM_GROUP_NOT_FOUND`. */
const findActiveScimGroup = async (database: QueryableDatabase, identityConnectionId: string, scimGroupId: string) => {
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
  return group
}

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
    grants.get(row.agentId)!.push({ id: row.id, target: grantRowTarget(row) })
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

/** A grant row's target as the API shows it, in the shape role mappings use. */
export const grantRowTarget = (row: GrantTargetRow): OrgAgentGrant['target'] =>
  row.localGroupId !== null
    ? { kind: 'local_group', groupId: row.localGroupId, name: row.localGroupName ?? '' }
    : {
        kind: 'scim_group',
        connectionId: row.connectionId!,
        scimGroupId: row.scimGroupId!,
        displayName: row.displayName,
      }

const grantEventMetadata = (agentId: string, row: Pick<GrantRow, 'localGroupId' | 'scimGroupId'>) => ({
  resourceType: 'agent',
  resourceId: agentId,
  ...(row.localGroupId !== null ? { localGroupId: row.localGroupId } : { scimGroupId: row.scimGroupId }),
})

/**
 * Change an agent's grants by a delta, inside the caller's transaction (which holds the agent's row
 * lock): insert the `added` targets the agent doesn't have yet and delete the `removed` ones it has,
 * leaving every other grant alone, so a save never undoes another admin's grant. A target in both
 * lists is left as it is. Only added targets are checked, so a kept grant whose connection was
 * retired since never blocks a save. Only rows the delete returned get a `.deleted` event, so a
 * grant two saves drop is reported once.
 */
export const changeAgentGrants = async (
  tx: QueryableDatabase,
  {
    agentId,
    added = [],
    removed = [],
    actorId,
  }: { agentId: string; added?: OrgAgentGrantTarget[]; removed?: OrgAgentGrantTarget[]; actorId: string },
) => {
  const orgId = getCurrentOrganizationId()
  const removedKeys = new Set(removed.map(targetKey))
  const addedKeys = new Set(added.map(targetKey))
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
  const toAdd = [...new Map(added.map((target) => [targetKey(target), target]))]
    .filter(([key]) => !currentKeys.has(key) && !removedKeys.has(key))
    .map(([, target]) => target)
  const removedIds = current
    .filter((row) => removedKeys.has(rowKey(row)) && !addedKeys.has(rowKey(row)))
    .map((row) => row.id)
  const actor = { type: 'user', id: actorId } as const

  for (const target of toAdd) {
    if ('localGroupId' in target) {
      await findGroup(tx, target.localGroupId)
    } else {
      await findActiveScimGroup(tx, target.identityConnectionId, target.scimGroupId)
    }
  }
  for (const target of toAdd) {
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
  // A hard delete: a grant is access state, not user content, and the audit event keeps its history.
  const deleted = await tx.delete(orgResourceGrant).where(inArray(orgResourceGrant.id, removedIds)).returning()
  for (const row of deleted) {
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

/** The usable (live, enabled) admin agents a local group is granted, by name, for the group's panel. */
export const listLocalGroupAgentGrants = async (
  database: QueryableDatabase,
  { localGroupId }: LocalGroupAgentGrantsQuery,
): Promise<GroupOrgAgentGrant[]> => {
  const rows = await selectUsableAgentGrants(database, eq(orgResourceGrant.localGroupId, localGroupId))
  return rows.map(({ grantId, id, name }) => ({ grantId, agent: { id, name } }))
}

/**
 * The usable admin agents granted to any SCIM group of one connection, each with the SCIM group it
 * reaches, as role mappings list a connection's. One read serves a page of the connection's groups.
 */
export const listConnectionAgentGrants = async (
  database: QueryableDatabase,
  { identityConnectionId }: ConnectionOrgAgentGrantsQuery,
): Promise<ConnectionOrgAgentGrant[]> => {
  const rows = await selectUsableAgentGrants(database, eq(orgResourceGrant.identityConnectionId, identityConnectionId))
  return rows.map(({ grantId, id, name, scimGroupId }) => ({ grantId, scimGroupId: scimGroupId!, agent: { id, name } }))
}

/** Agent grants matching `target` on live, enabled admin agents, by agent name: what members can use. */
const selectUsableAgentGrants = (database: QueryableDatabase, target: SQL) =>
  database
    .select({
      grantId: orgResourceGrant.id,
      scimGroupId: orgResourceGrant.scimGroupId,
      id: orgAgent.id,
      name: orgAgent.name,
    })
    .from(orgResourceGrant)
    .innerJoin(
      orgAgent,
      and(eq(orgAgent.id, orgResourceGrant.resourceId), liveOrgAgentsWhere('admin'), eq(orgAgent.enabled, true)),
    )
    .where(
      and(eq(orgResourceGrant.orgId, getCurrentOrganizationId()), eq(orgResourceGrant.resourceType, 'agent'), target),
    )
    .orderBy(asc(orgAgent.name), asc(orgAgent.id), asc(orgResourceGrant.scimGroupId))

/**
 * The agents every member with access may use, by name: the usable deployment agents, open to
 * everyone. What someone new reaches before any group, for the invite form.
 */
export const listOpenAgentAccess = async (database: QueryableDatabase): Promise<MemberOrgAgentAccess[]> => {
  const rows = await database
    .select({
      id: orgAgent.id,
      name: orgAgent.name,
      providerConnectionId: orgAgent.providerConnectionId,
      liveConnectionId: orgProviderConnection.id,
    })
    .from(orgAgent)
    .leftJoin(orgProviderConnection, liveProviderConnectionJoin())
    .where(and(liveOrgAgentsWhere('deployment'), eq(orgAgent.enabled, true)))
    .orderBy(asc(orgAgent.name), asc(orgAgent.id))
  return rows
    .filter((row) => isUsableDeploymentAgent(row, row.liveConnectionId !== null))
    .map(({ id, name }) => ({ agent: { id, name, origin: 'deployment' }, sources: [{ kind: 'everyone' }] }))
}

/**
 * The agents a member may use and why, for the member's panel: every usable deployment agent
 * (`listOpenAgentAccess`), as open to everyone, then each enabled admin agent granted to one of
 * their groups, with the grants that reach them. `groups` is null for a user without access, who gets none.
 */
export const listMemberAgentAccess = async (
  database: QueryableDatabase,
  groups: MemberGroups | null,
): Promise<MemberOrgAgentAccess[]> => {
  if (!groups) {
    return []
  }
  const targets = memberGrantTargetsWhere(groups)
  const grantRows =
    targets.length === 0
      ? []
      : await database
          .select({
            agentId: orgAgent.id,
            agentName: orgAgent.name,
            localGroupId: orgResourceGrant.localGroupId,
            localGroupName: localGroup.name,
            connectionId: orgResourceGrant.identityConnectionId,
            scimGroupId: orgResourceGrant.scimGroupId,
            displayName: scimGroup.displayName,
          })
          .from(orgResourceGrant)
          .innerJoin(
            orgAgent,
            and(eq(orgAgent.id, orgResourceGrant.resourceId), liveOrgAgentsWhere('admin'), eq(orgAgent.enabled, true)),
          )
          .leftJoin(localGroup, eq(localGroup.id, orgResourceGrant.localGroupId))
          .leftJoin(scimGroup, eq(scimGroup.id, orgResourceGrant.scimGroupId))
          .where(
            and(
              eq(orgResourceGrant.orgId, getCurrentOrganizationId()),
              eq(orgResourceGrant.resourceType, 'agent'),
              or(...targets),
            ),
          )
          .orderBy(asc(orgAgent.name), asc(orgAgent.id), asc(orgResourceGrant.createdAt))
  const granted = new Map<string, MemberOrgAgentAccess>()
  for (const row of grantRows) {
    const access = granted.get(row.agentId) ?? {
      agent: { id: row.agentId, name: row.agentName, origin: 'admin' as const },
      sources: [],
    }
    access.sources.push(grantRowTarget(row))
    granted.set(row.agentId, access)
  }
  return [...(await listOpenAgentAccess(database)), ...granted.values()]
}
