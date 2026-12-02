/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import {
  groupRoleMapping,
  identityConnection,
  invitation,
  invitationLocalGroup,
  localGroup,
  orgDomain,
  user,
} from '@/db/schema'
import { and, asc, desc, eq, gt, ilike, inArray, lte, or } from 'drizzle-orm'
import { getCurrentOrganizationId } from '../current-organization'
import { type DomainCheckError, verificationRecordName, verificationRecordValue } from '../domains'
import { adminRole, memberRole } from '../roles'
import { escapeLike } from './members'
import { beforeTimestampCursor, exactTimestamp, type Page, toPage } from './pagination'

export type InvitationStatus = (typeof invitation.$inferSelect)['status']

export type InvitationView = {
  id: string
  email: string
  name: string | null
  role: typeof memberRole | typeof adminRole
  /** With the roles each maps to: a group mapped to admin grants it as the role does. */
  groups: { id: string; name: string; roles: string[] }[]
  status: InvitationStatus
  expiresAt: Date
  idpOverride: boolean
  invitedBy: string | null
  createdAt: Date
  /** Why it waits in review, while it does. */
  heldReason: (typeof invitation.$inferSelect)['heldReason']
  /** Who joined while it was pending, and how: set while it waits in review. Null once they're gone. */
  joined: {
    userId: string
    name: string
    email: string
    via: NonNullable<(typeof invitation.$inferSelect)['joinedVia']>
    connection: { id: string; name: string } | null
  } | null
}

/** Invitation rows as an admin sees them, never with their token hash, with their groups by name. */
export const toInvitationViews = async (
  database: QueryableDatabase,
  rows: (typeof invitation.$inferSelect)[],
): Promise<InvitationView[]> => {
  const groups =
    rows.length === 0
      ? []
      : await database
          .select({ invitationId: invitationLocalGroup.invitationId, id: localGroup.id, name: localGroup.name })
          .from(invitationLocalGroup)
          .innerJoin(localGroup, eq(localGroup.id, invitationLocalGroup.localGroupId))
          .where(
            inArray(
              invitationLocalGroup.invitationId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(localGroup.name), asc(localGroup.id))
  const mappings =
    groups.length === 0
      ? []
      : await database
          .select({ groupId: groupRoleMapping.localGroupId, role: groupRoleMapping.role })
          .from(groupRoleMapping)
          .where(
            inArray(
              groupRoleMapping.localGroupId,
              groups.map((group) => group.id),
            ),
          )
  const joinedIds = rows.flatMap((row) => (row.joinedUserId ? [row.joinedUserId] : []))
  const connectionIds = rows.flatMap((row) => (row.joinedConnectionId ? [row.joinedConnectionId] : []))
  const [joinedUsers, joinedConnections] = await Promise.all([
    joinedIds.length === 0
      ? []
      : database
          .select({ id: user.id, name: user.name, email: user.email })
          .from(user)
          .where(inArray(user.id, joinedIds)),
    connectionIds.length === 0
      ? []
      : database
          .select({ id: identityConnection.id, name: identityConnection.name })
          .from(identityConnection)
          .where(inArray(identityConnection.id, connectionIds)),
  ])
  const joinedOf = (row: typeof invitation.$inferSelect): InvitationView['joined'] => {
    const joinedUser = joinedUsers.find((candidate) => candidate.id === row.joinedUserId)
    if (!joinedUser || !row.joinedVia) {
      return null
    }
    return {
      userId: joinedUser.id,
      name: joinedUser.name,
      email: joinedUser.email,
      via: row.joinedVia,
      connection: joinedConnections.find((connection) => connection.id === row.joinedConnectionId) ?? null,
    }
  }
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.proposedRole === adminRole ? adminRole : memberRole,
    groups: groups
      .filter((group) => group.invitationId === row.id)
      .map(({ id, name }) => ({
        id,
        name,
        roles: mappings.filter((mapping) => mapping.groupId === id).map((mapping) => mapping.role),
      })),
    status: row.status,
    expiresAt: row.expiresAt,
    idpOverride: row.idpOverride,
    invitedBy: row.invitedBy,
    createdAt: row.createdAt,
    heldReason: row.heldReason,
    joined: joinedOf(row),
  }))
}

/** Invitations past their expiry (`true`), before it (`false`), or either (`undefined`). */
const expiryFilter = (expired: boolean | undefined) => {
  if (expired === undefined) {
    return undefined
  }
  const now = new Date()
  return expired ? lte(invitation.expiresAt, now) : gt(invitation.expiresAt, now)
}

/**
 * The org's invitations in one status, newest first, one page at a time. `q` matches part of the
 * email or the name; `expired` keeps only the ones past (`true`) or before (`false`) their expiry.
 */
export const listInvitations = async (
  database: QueryableDatabase,
  {
    status,
    q,
    expired,
    after,
    limit,
  }: { status: InvitationStatus; q?: string; expired?: boolean; after?: [string, string]; limit: number },
): Promise<Page<InvitationView>> => {
  const rows = await database
    .select({ invitation, cursorAt: exactTimestamp(invitation.createdAt) })
    .from(invitation)
    .where(
      and(
        eq(invitation.orgId, getCurrentOrganizationId()),
        eq(invitation.status, status),
        q ? or(ilike(invitation.email, `%${escapeLike(q)}%`), ilike(invitation.name, `%${escapeLike(q)}%`)) : undefined,
        expiryFilter(expired),
        after ? beforeTimestampCursor(invitation.createdAt, invitation.id, after) : undefined,
      ),
    )
    .orderBy(desc(invitation.createdAt), desc(invitation.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.cursorAt, row.invitation.id])
  return {
    items: await toInvitationViews(
      database,
      page.items.map((row) => row.invitation),
    ),
    nextCursor: page.nextCursor,
  }
}

export type DomainView = {
  id: string
  domain: string
  verifiedAt: Date | null
  lastCheckedAt: Date | null
  lastCheckError: DomainCheckError | null
  enrollmentEnabled: boolean
  claimedBy: { id: string; name: string } | null
  /** The TXT record that verifies the domain. */
  record: { name: string; value: string }
  createdAt: Date
}

/** A domain row as an admin sees it, with the record to publish. */
export const toDomainView = (
  row: typeof orgDomain.$inferSelect,
  claimedBy: DomainView['claimedBy'] = null,
): DomainView => ({
  id: row.id,
  domain: row.domain,
  verifiedAt: row.verifiedAt,
  lastCheckedAt: row.lastCheckedAt,
  lastCheckError: row.lastCheckError,
  enrollmentEnabled: row.enrollmentEnabled,
  claimedBy,
  record: { name: verificationRecordName(row.domain), value: verificationRecordValue(row.verificationToken) },
  createdAt: row.createdAt,
})

const selectDomains = async (database: QueryableDatabase, domainId?: string) => {
  const rows = await database
    .select({ domain: orgDomain, connectionName: identityConnection.name })
    .from(orgDomain)
    .leftJoin(identityConnection, eq(identityConnection.id, orgDomain.claimedByConnectionId))
    .where(and(eq(orgDomain.orgId, getCurrentOrganizationId()), domainId ? eq(orgDomain.id, domainId) : undefined))
    .orderBy(asc(orgDomain.domain))
  return rows.map(({ domain, connectionName }) =>
    toDomainView(
      domain,
      domain.claimedByConnectionId && connectionName
        ? { id: domain.claimedByConnectionId, name: connectionName }
        : null,
    ),
  )
}

/** The org's domains, by name. */
export const listDomains = (database: QueryableDatabase) => selectDomains(database)

/** One domain as an admin sees it, after a change. */
export const getDomain = async (database: QueryableDatabase, domainId: string) =>
  (await selectDomains(database, domainId))[0]
