/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  identityConnection,
  invitation,
  invitationLocalGroup,
  localGroup,
  localGroupMember,
  orgMembership,
  orgResourceGrant,
  scimGroup,
  scimGroupMember,
  scimUser,
  user,
} from '@/db/schema'
import type { GroupSource } from '@shared/admin-api'
import { APIError } from 'better-auth'
import { and, asc, count, eq, gt, ilike, inArray, or, type SQL, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { connectionSummaries } from './connections'
import { escapeLike } from './escape-like'
import { type Page, toPage } from './pagination'

/*
 * The org's groups: its own (local) and those synced from an IdP over SCIM. A local group is
 * edited here; a synced group is read-only, because its IdP owns its name and members and the next
 * sync would undo an edit. Local changes are hard deletes: these are configuration rows with no
 * `deleted_at`, and each change's audit event keeps the history.
 */

export type GroupView = {
  id: string
  name: string
  description: string | null
  memberCount: number
  createdAt: Date
  source: GroupSource
}

export const groupNotFound = () => new APIError('NOT_FOUND', { message: 'Group not found', code: 'GROUP_NOT_FOUND' })

/** The join that keeps a SCIM group only while its connection is the org's and still provisioning. */
export const liveScimConnection = () =>
  and(
    eq(identityConnection.scimConnectionId, scimGroup.connectionId),
    eq(identityConnection.orgId, getCurrentOrganizationId()),
    eq(identityConnection.status, 'active'),
  )

/** The local group, else a 404; a synced group's id is a 409, since only its IdP can change it. */
export const findGroup = async (database: QueryableDatabase, groupId: string) => {
  const [row] = await database
    .select()
    .from(localGroup)
    .where(and(eq(localGroup.id, groupId), eq(localGroup.orgId, getCurrentOrganizationId())))
  if (row) {
    return row
  }
  const [synced] = await database
    .select({ id: scimGroup.id })
    .from(scimGroup)
    .innerJoin(identityConnection, liveScimConnection())
    .where(eq(scimGroup.id, groupId))
  if (synced) {
    throw new APIError('CONFLICT', {
      message: 'This group is synced from an identity provider: change it there',
      code: 'GROUP_MANAGED_BY_IDP',
    })
  }
  throw groupNotFound()
}

/** The member's membership id in the current org, else a 404 `MEMBER_NOT_FOUND`. */
export const findMembershipId = async (database: QueryableDatabase, userId: string) => {
  const [row] = await database
    .select({ id: orgMembership.id })
    .from(orgMembership)
    .where(and(eq(orgMembership.userId, userId), eq(orgMembership.orgId, getCurrentOrganizationId())))
  if (!row) {
    throw new APIError('NOT_FOUND', { message: 'Member not found', code: 'MEMBER_NOT_FOUND' })
  }
  return row.id
}

type GroupRow = { id: string; name: string; description: string | null; createdAt: Date; connectionId: string | null }

/** Each group's member count and source. A row with a connection is a synced group. */
const toGroupViews = async (database: QueryableDatabase, rows: GroupRow[]): Promise<GroupView[]> => {
  const localIds = rows.flatMap((row) => (row.connectionId ? [] : row.id))
  const scimIds = rows.flatMap((row) => (row.connectionId ? row.id : []))
  const [localCounts, scimCounts, connections] = await Promise.all([
    localIds.length === 0
      ? []
      : database
          .select({ groupId: localGroupMember.localGroupId, members: count() })
          .from(localGroupMember)
          .where(inArray(localGroupMember.localGroupId, localIds))
          .groupBy(localGroupMember.localGroupId),
    scimIds.length === 0
      ? []
      : database
          .select({ groupId: scimGroupMember.groupId, members: count() })
          .from(scimGroupMember)
          .where(inArray(scimGroupMember.groupId, scimIds))
          .groupBy(scimGroupMember.groupId),
    connectionSummaries(
      database,
      rows.flatMap((row) => row.connectionId ?? []),
    ),
  ])
  const counts = new Map([...localCounts, ...scimCounts].map((row) => [row.groupId, row.members]))
  return rows.map((row) => {
    const connection = row.connectionId ? connections.get(row.connectionId) : undefined
    const source: GroupSource = connection ? { kind: 'scim', connection } : { kind: 'local' }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      createdAt: row.createdAt,
      memberCount: counts.get(row.id) ?? 0,
      source,
    }
  })
}

/**
 * Local and synced groups as one name-ordered query, so a page and its cursor hold both kinds.
 * `localWhere` and `scimWhere` narrow each side; `null` leaves that side out.
 */
const selectGroupRows = (
  database: QueryableDatabase,
  {
    localWhere,
    scimWhere,
    limit,
  }: { localWhere: SQL | undefined | null; scimWhere: SQL | undefined | null; limit: number },
): Promise<GroupRow[]> => {
  const local = database
    .select({
      id: localGroup.id,
      name: localGroup.name,
      description: localGroup.description,
      createdAt: localGroup.createdAt,
      connectionId: sql<string | null>`null::text`.as('connection_id'),
    })
    .from(localGroup)
    .where(and(eq(localGroup.orgId, getCurrentOrganizationId()), localWhere ?? undefined))
  const scim = database
    .select({
      id: scimGroup.id,
      name: scimGroup.displayName,
      description: sql<string | null>`null::text`.as('description'),
      createdAt: scimGroup.createdAt,
      connectionId: sql<string | null>`${identityConnection.id}`.as('connection_id'),
    })
    .from(scimGroup)
    .innerJoin(identityConnection, liveScimConnection())
    .where(scimWhere ?? undefined)
  if (scimWhere === null) {
    return local.orderBy(asc(localGroup.name), asc(localGroup.id)).limit(limit)
  }
  if (localWhere === null) {
    return scim.orderBy(asc(scimGroup.displayName), asc(scimGroup.id)).limit(limit)
  }
  return local
    .unionAll(scim)
    .orderBy(sql`name`, sql`id`)
    .limit(limit)
}

/**
 * The org's groups by name, both kinds, one page at a time. `q` matches part of the name;
 * `source` keeps one kind.
 */
export const listGroups = async (
  database: QueryableDatabase,
  { q, after, limit, source }: { q?: string; after?: [string, string]; limit: number; source?: GroupSource['kind'] },
): Promise<Page<GroupView>> => {
  const pattern = q ? `%${escapeLike(q)}%` : undefined
  const filter = (name: PgColumn, id: PgColumn) =>
    and(
      pattern ? ilike(name, pattern) : undefined,
      after ? or(gt(name, after[0]), and(eq(name, after[0]), gt(id, after[1]))) : undefined,
    )
  const rows = await selectGroupRows(database, {
    localWhere: source === 'scim' ? null : filter(localGroup.name, localGroup.id),
    scimWhere: source === 'local' ? null : filter(scimGroup.displayName, scimGroup.id),
    limit: limit + 1,
  })
  const page = toPage(rows, limit, (row) => [row.name, row.id])
  return { items: await toGroupViews(database, page.items), nextCursor: page.nextCursor }
}

/** One group of either kind, else a 404. */
export const getGroup = async (database: QueryableDatabase, groupId: string) => {
  const rows = await selectGroupRows(database, {
    localWhere: eq(localGroup.id, groupId),
    scimWhere: eq(scimGroup.id, groupId),
    limit: 1,
  })
  if (rows.length === 0) {
    throw groupNotFound()
  }
  const [view] = await toGroupViews(database, rows)
  return view
}

/** Create a local group. Names are unique per org, ignoring case. */
export const createLocalGroup = async (
  database: typeof DbType,
  { name, description, actorId }: { name: string; description?: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const [created] = await tx
      .insert(localGroup)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        name,
        description: description ?? null,
        createdBy: actorId,
      })
      .returning()
    await insertAuditEvent(tx, {
      action: 'local_group.created',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'local_group', id: created.id },
      metadata: { name },
    })
    return created
  })

/** Rename a local group or change its description. */
export const updateLocalGroup = async (
  database: typeof DbType,
  { groupId, name, description, actorId }: { groupId: string; name?: string; description?: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const current = await findGroup(tx, groupId)
    const changes = {
      ...(name !== undefined && name !== current.name ? { name: { from: current.name, to: name } } : {}),
      ...(description !== undefined && description !== current.description
        ? { description: { from: current.description, to: description } }
        : {}),
    }
    if (Object.keys(changes).length === 0) {
      return current
    }
    const [updated] = await tx
      .update(localGroup)
      // Only the fields that changed, so a concurrent edit of the other one is not overwritten.
      .set({ ...('name' in changes ? { name } : {}), ...('description' in changes ? { description } : {}) })
      .where(eq(localGroup.id, groupId))
      .returning()
    await insertAuditEvent(tx, {
      action: 'local_group.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'local_group', id: groupId },
      changes,
    })
    return updated
  })

/**
 * Delete a local group; its members, org agent grants and place in invitations go with it, and the
 * group's event lists the agents it was granted and the invitations, pending or waiting in review,
 * that carried it.
 */
export const deleteLocalGroup = async (
  database: typeof DbType,
  { groupId, actorId }: { groupId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    // Locked, so a grant added meanwhile waits for the delete instead of being cascaded unrecorded.
    await tx.select({ id: localGroup.id }).from(localGroup).where(eq(localGroup.id, groupId)).for('update')
    await findGroup(tx, groupId)
    const group = await getGroup(tx, groupId)
    const agentGrants = await tx
      .select({ resourceId: orgResourceGrant.resourceId })
      .from(orgResourceGrant)
      .where(and(eq(orgResourceGrant.localGroupId, groupId), eq(orgResourceGrant.resourceType, 'agent')))
    const pendingInvitations = await tx
      .select({ id: invitation.id })
      .from(invitationLocalGroup)
      .innerJoin(invitation, eq(invitation.id, invitationLocalGroup.invitationId))
      .where(and(eq(invitationLocalGroup.localGroupId, groupId), inArray(invitation.status, ['pending', 'in_review'])))
    await tx.delete(localGroup).where(eq(localGroup.id, groupId))
    await insertAuditEvent(tx, {
      action: 'local_group.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'local_group', id: groupId },
      metadata: {
        name: group.name,
        memberCount: group.memberCount,
        orgAgentGrants: agentGrants.map((grant) => grant.resourceId),
        pendingInvitationIds: pendingInvitations.map((row) => row.id),
      },
    })
  })

export type GroupMemberView = { userId: string; email: string; name: string; addedAt: Date }

/** A group's members by email, one page at a time: a synced group's are those its IdP put in it. */
export const listGroupMembers = async (
  database: QueryableDatabase,
  { groupId, after, limit }: { groupId: string; after?: string; limit: number },
): Promise<Page<GroupMemberView>> => {
  const group = await getGroup(database, groupId)
  const rows =
    group.source.kind === 'local'
      ? await database
          .select({ userId: user.id, email: user.email, name: user.name, addedAt: localGroupMember.createdAt })
          .from(localGroupMember)
          .innerJoin(orgMembership, eq(orgMembership.id, localGroupMember.membershipId))
          .innerJoin(user, eq(user.id, orgMembership.userId))
          .where(and(eq(localGroupMember.localGroupId, groupId), after ? gt(user.email, after) : undefined))
          .orderBy(asc(user.email))
          .limit(limit + 1)
      : await database
          .select({ userId: user.id, email: user.email, name: user.name, addedAt: scimGroupMember.createdAt })
          .from(scimGroupMember)
          .innerJoin(scimUser, eq(scimUser.id, scimGroupMember.scimUserId))
          .innerJoin(user, eq(user.id, scimUser.userId))
          .where(and(eq(scimGroupMember.groupId, groupId), after ? gt(user.email, after) : undefined))
          .orderBy(asc(user.email))
          .limit(limit + 1)
  return toPage(rows, limit, (row) => [row.email])
}

/**
 * The groups of each membership, both kinds, by name. Synced ones only while their connection provisions and the
 * member's SCIM record on it is active.
 */
export const groupsOfMemberships = async (database: QueryableDatabase, membershipIds: string[]) => {
  const orgId = getCurrentOrganizationId()
  const [local, synced] = await Promise.all([
    database
      .select({ membershipId: localGroupMember.membershipId, id: localGroup.id, name: localGroup.name })
      .from(localGroupMember)
      .innerJoin(localGroup, eq(localGroup.id, localGroupMember.localGroupId))
      .where(and(eq(localGroupMember.orgId, orgId), inArray(localGroupMember.membershipId, membershipIds))),
    database
      .select({
        membershipId: orgMembership.id,
        id: scimGroup.id,
        name: scimGroup.displayName,
        connectionId: identityConnection.id,
      })
      .from(scimGroupMember)
      // As in `loadMemberGroups`, which grants and the usage limit read.
      .innerJoin(scimUser, and(eq(scimUser.id, scimGroupMember.scimUserId), eq(scimUser.active, true)))
      .innerJoin(orgMembership, and(eq(orgMembership.userId, scimUser.userId), eq(orgMembership.orgId, orgId)))
      .innerJoin(scimGroup, eq(scimGroup.id, scimGroupMember.groupId))
      .innerJoin(identityConnection, liveScimConnection())
      .where(inArray(orgMembership.id, membershipIds)),
  ])
  const connections = await connectionSummaries(
    database,
    synced.map((row) => row.connectionId),
  )
  const groups = [
    ...local.map((row) => ({ ...row, source: { kind: 'local' } as GroupSource })),
    ...synced.flatMap((row) => {
      const connection = connections.get(row.connectionId)
      return connection
        ? [
            {
              membershipId: row.membershipId,
              id: row.id,
              name: row.name,
              source: { kind: 'scim', connection } as GroupSource,
            },
          ]
        : []
    }),
  ].sort((a, b) => a.name.localeCompare(b.name))
  return (membershipId: string) =>
    groups.filter((group) => group.membershipId === membershipId).map(({ id, name, source }) => ({ id, name, source }))
}

/** Add a member to a local group. Adding someone already in it changes nothing. */
export const addLocalGroupMember = async (
  database: typeof DbType,
  { groupId, userId, actorId }: { groupId: string; userId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    await findGroup(tx, groupId)
    const membershipId = await findMembershipId(tx, userId)
    const [added] = await tx
      .insert(localGroupMember)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        localGroupId: groupId,
        membershipId,
        addedBy: actorId,
      })
      .onConflictDoNothing()
      .returning()
    if (added) {
      await insertAuditEvent(tx, {
        action: 'local_group.member_added',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'local_group', id: groupId },
        metadata: { userId },
      })
    }
  })

/** Remove a member from a local group. Removing someone not in it changes nothing. */
export const removeLocalGroupMember = async (
  database: typeof DbType,
  { groupId, userId, actorId }: { groupId: string; userId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    await findGroup(tx, groupId)
    const membershipId = await findMembershipId(tx, userId)
    const [removed] = await tx
      .delete(localGroupMember)
      .where(and(eq(localGroupMember.localGroupId, groupId), eq(localGroupMember.membershipId, membershipId)))
      .returning()
    if (removed) {
      await insertAuditEvent(tx, {
        action: 'local_group.member_removed',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'local_group', id: groupId },
        metadata: { userId },
      })
    }
  })

export type ScimGroupView = {
  id: string
  displayName: string
  externalId: string | null
  memberCount: number
}

/** A connection's SCIM groups by name, one page at a time, read-only: the IdP owns them. */
export const listScimGroups = async (
  database: QueryableDatabase,
  { identityConnectionId, after, limit }: { identityConnectionId: string; after?: [string, string]; limit: number },
): Promise<Page<ScimGroupView>> => {
  const [connection] = await database
    .select({ scimConnectionId: identityConnection.scimConnectionId })
    .from(identityConnection)
    .where(
      and(eq(identityConnection.id, identityConnectionId), eq(identityConnection.orgId, getCurrentOrganizationId())),
    )
  if (!connection?.scimConnectionId) {
    throw new APIError('NOT_FOUND', { message: 'SCIM connection not found', code: 'SCIM_CONNECTION_NOT_FOUND' })
  }
  const rows = await database
    .select({ id: scimGroup.id, displayName: scimGroup.displayName, externalId: scimGroup.externalId })
    .from(scimGroup)
    .where(
      and(
        eq(scimGroup.connectionId, connection.scimConnectionId),
        after
          ? or(
              gt(scimGroup.displayName, after[0]),
              and(eq(scimGroup.displayName, after[0]), gt(scimGroup.id, after[1])),
            )
          : undefined,
      ),
    )
    .orderBy(asc(scimGroup.displayName), asc(scimGroup.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.displayName, row.id])
  const ids = page.items.map((row) => row.id)
  const counts =
    ids.length === 0
      ? []
      : await database
          .select({ groupId: scimGroupMember.groupId, members: count() })
          .from(scimGroupMember)
          .where(inArray(scimGroupMember.groupId, ids))
          .groupBy(scimGroupMember.groupId)
  return {
    items: page.items.map((row) => ({
      ...row,
      memberCount: counts.find((entry) => entry.groupId === row.id)?.members ?? 0,
    })),
    nextCursor: page.nextCursor,
  }
}
