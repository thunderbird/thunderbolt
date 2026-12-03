/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  identityConnection,
  localGroup,
  localGroupMember,
  orgMembership,
  scimGroup,
  scimGroupMember,
  user,
} from '@/db/schema'
import { APIError } from 'better-auth'
import { and, asc, count, eq, gt, ilike, inArray, or } from 'drizzle-orm'
import { insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { escapeLike } from './members'
import { type Page, toPage } from './pagination'

/*
 * Local groups and their members. All hard deletes: these are configuration rows with no
 * `deleted_at`, and each change's audit event keeps the history.
 */

export type LocalGroupView = {
  id: string
  name: string
  description: string | null
  memberCount: number
  createdAt: Date
}

const groupNotFound = () => new APIError('NOT_FOUND', { message: 'Group not found', code: 'GROUP_NOT_FOUND' })

const findGroup = async (database: QueryableDatabase, groupId: string) => {
  const [row] = await database
    .select()
    .from(localGroup)
    .where(and(eq(localGroup.id, groupId), eq(localGroup.orgId, getCurrentOrganizationId())))
  if (!row) {
    throw groupNotFound()
  }
  return row
}

const findMembershipId = async (database: QueryableDatabase, userId: string) => {
  const [row] = await database
    .select({ id: orgMembership.id })
    .from(orgMembership)
    .where(and(eq(orgMembership.userId, userId), eq(orgMembership.orgId, getCurrentOrganizationId())))
  if (!row) {
    throw new APIError('NOT_FOUND', { message: 'Member not found', code: 'MEMBER_NOT_FOUND' })
  }
  return row.id
}

/** How many members each group has. */
const withCounts = async (
  database: QueryableDatabase,
  groups: (typeof localGroup.$inferSelect)[],
): Promise<LocalGroupView[]> => {
  if (groups.length === 0) {
    return []
  }
  const counts = await database
    .select({ groupId: localGroupMember.localGroupId, members: count() })
    .from(localGroupMember)
    .where(
      inArray(
        localGroupMember.localGroupId,
        groups.map((group) => group.id),
      ),
    )
    .groupBy(localGroupMember.localGroupId)
  return groups.map((group) => ({
    id: group.id,
    name: group.name,
    description: group.description,
    createdAt: group.createdAt,
    memberCount: counts.find((row) => row.groupId === group.id)?.members ?? 0,
  }))
}

/** The org's local groups by name, one page at a time. `q` matches part of the name. */
export const listLocalGroups = async (
  database: QueryableDatabase,
  { q, after, limit }: { q?: string; after?: [string, string]; limit: number },
): Promise<Page<LocalGroupView>> => {
  const rows = await database
    .select()
    .from(localGroup)
    .where(
      and(
        eq(localGroup.orgId, getCurrentOrganizationId()),
        q ? ilike(localGroup.name, `%${escapeLike(q)}%`) : undefined,
        after
          ? or(gt(localGroup.name, after[0]), and(eq(localGroup.name, after[0]), gt(localGroup.id, after[1])))
          : undefined,
      ),
    )
    .orderBy(asc(localGroup.name), asc(localGroup.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.name, row.id])
  return { items: await withCounts(database, page.items), nextCursor: page.nextCursor }
}

export const getLocalGroup = async (database: QueryableDatabase, groupId: string) => {
  const [view] = await withCounts(database, [await findGroup(database, groupId)])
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

/** Delete a local group; its memberships go with it. */
export const deleteLocalGroup = async (
  database: typeof DbType,
  { groupId, actorId }: { groupId: string; actorId: string },
) =>
  database.transaction(async (tx) => {
    const [group] = await withCounts(tx, [await findGroup(tx, groupId)])
    await tx.delete(localGroup).where(eq(localGroup.id, groupId))
    await insertAuditEvent(tx, {
      action: 'local_group.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'local_group', id: groupId },
      metadata: { name: group.name, memberCount: group.memberCount },
    })
  })

export type LocalGroupMemberView = { userId: string; email: string; name: string; addedAt: Date }

/** A local group's members by email, one page at a time. */
export const listLocalGroupMembers = async (
  database: QueryableDatabase,
  { groupId, after, limit }: { groupId: string; after?: string; limit: number },
): Promise<Page<LocalGroupMemberView>> => {
  await findGroup(database, groupId)
  const rows = await database
    .select({ userId: user.id, email: user.email, name: user.name, addedAt: localGroupMember.createdAt })
    .from(localGroupMember)
    .innerJoin(orgMembership, eq(orgMembership.id, localGroupMember.membershipId))
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(and(eq(localGroupMember.localGroupId, groupId), after ? gt(user.email, after) : undefined))
    .orderBy(asc(user.email))
    .limit(limit + 1)
  return toPage(rows, limit, (row) => [row.email])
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
