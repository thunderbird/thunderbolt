/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  account,
  identityConnection,
  memberRoleGrant,
  membershipSource,
  orgMembership,
  scimIdentityTombstone,
  session,
  ssoProvider,
  user,
} from '@/db/schema'
import type { GroupSource } from '@shared/admin-api'
import { APIError } from 'better-auth'
import { and, asc, eq, gt, ilike, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import {
  type AccessDecision,
  type AccessState,
  computeAccess,
  idpManagingSources,
  isCountedSource,
  type MembershipSourceRow,
  requiresSso,
} from '../access'
import { normalizeEmail } from '@/lib/email'
import { insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { adminRole, type assignableRoles } from '../roles'
import { escapeLike } from './escape-like'
import { groupsOfMemberships } from './groups'
import { type Page, toPage } from './pagination'

/** What the IdP owns on a member it manages: an admin can't edit these here. */
export const idpManagedFields = ['email', 'name', 'scimGroups', 'status'] as const

/** A role the member holds and the grant it comes from. */
export type MemberRoleSource = {
  role: string
  from: 'local' | 'bootstrap'
}

export type MemberView = {
  userId: string
  email: string
  name: string
  joinedAt: Date
  access: AccessDecision
  blocked: { at: Date; by: string | null; reason: string | null } | null
  sources: {
    kind: MembershipSourceRow['kind']
    status: MembershipSourceRow['status']
    connection: { id: string; name: string } | null
  }[]
  /** Every role the member holds and where it comes from. Usable only while `access` allows them in. */
  roles: MemberRoleSource[]
  /** Every group the member is in, by name: the org's own and those synced from an IdP. */
  groups: { id: string; name: string; source: GroupSource }[]
  /** Null when no IdP manages the member. */
  idpManaged: { connections: { id: string; name: string }[]; fields: typeof idpManagedFields } | null
  requiresSso: boolean
}

type MembershipWithUser = {
  membershipId: string
  userId: string
  email: string
  name: string
  joinedAt: Date
  blockedAt: Date | null
  blockedBy: string | null
  blockReason: string | null
}

const membershipColumns = {
  membershipId: orgMembership.id,
  userId: orgMembership.userId,
  email: user.email,
  name: user.name,
  joinedAt: orgMembership.createdAt,
  blockedAt: orgMembership.blockedAt,
  blockedBy: orgMembership.blockedBy,
  blockReason: orgMembership.blockReason,
}

const selectMemberships = (database: QueryableDatabase, ...filters: (SQL | undefined)[]) =>
  database
    .select(membershipColumns)
    .from(orgMembership)
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(and(eq(orgMembership.orgId, getCurrentOrganizationId()), ...filters))

const memberNotFound = () => new APIError('NOT_FOUND', { message: 'Member not found', code: 'MEMBER_NOT_FOUND' })

/**
 * Build the admin view of a batch of members with one query per table, then decide each one's
 * access and roles with the same pure functions sign-in uses, so the two can't disagree.
 */
const toMemberViews = async (database: QueryableDatabase, rows: MembershipWithUser[]): Promise<MemberView[]> => {
  if (rows.length === 0) {
    return []
  }
  const orgId = getCurrentOrganizationId()
  const membershipIds = rows.map((row) => row.membershipId)
  const [sources, grants, groupsOf] = await Promise.all([
    database
      .select({
        id: membershipSource.id,
        membershipId: membershipSource.membershipId,
        kind: membershipSource.kind,
        status: membershipSource.status,
        identityConnectionId: membershipSource.identityConnectionId,
        ref: membershipSource.ref,
      })
      .from(membershipSource)
      .where(inArray(membershipSource.membershipId, membershipIds)),
    database
      .select({
        membershipId: memberRoleGrant.membershipId,
        role: memberRoleGrant.role,
        source: memberRoleGrant.source,
      })
      .from(memberRoleGrant)
      .where(and(eq(memberRoleGrant.orgId, orgId), inArray(memberRoleGrant.membershipId, membershipIds))),
    groupsOfMemberships(database, membershipIds),
  ])
  const connectionIds = [...new Set(sources.flatMap((source) => source.identityConnectionId ?? []))]
  const connections =
    connectionIds.length === 0
      ? []
      : await database
          .select({
            id: identityConnection.id,
            name: identityConnection.name,
            status: identityConnection.status,
            ssoProviderId: identityConnection.ssoProviderId,
          })
          .from(identityConnection)
          .where(inArray(identityConnection.id, connectionIds))
  const connectionById = new Map(connections.map((connection) => [connection.id, connection]))
  const connectionStatusById = new Map(connections.map((connection) => [connection.id, connection.status]))
  const ssoConnectionIds = new Set(connections.flatMap((connection) => (connection.ssoProviderId ? connection.id : [])))
  const connectionRef = (id: string | null) => {
    const connection = id ? connectionById.get(id) : undefined
    return connection ? { id: connection.id, name: connection.name } : null
  }

  return rows.map((row) => {
    const memberSources = sources.filter((source) => source.membershipId === row.membershipId)
    const state: AccessState = {
      membership: { id: row.membershipId, orgId, userId: row.userId, blockedAt: row.blockedAt },
      sources: memberSources,
      connectionStatusById,
      ssoConnectionIds,
    }
    const managing = idpManagingSources(state)
    const roles: MemberRoleSource[] = grants
      .filter((grant) => grant.membershipId === row.membershipId)
      .map((grant) => ({ role: grant.role, from: grant.source }))
    return {
      userId: row.userId,
      email: row.email,
      name: row.name,
      joinedAt: row.joinedAt,
      access: computeAccess(state),
      blocked: row.blockedAt ? { at: row.blockedAt, by: row.blockedBy, reason: row.blockReason } : null,
      sources: memberSources.map((source) => ({
        kind: source.kind,
        status: source.status,
        connection: connectionRef(source.identityConnectionId),
      })),
      roles,
      groups: groupsOf(row.membershipId),
      idpManaged:
        managing.length === 0
          ? null
          : {
              connections: [...new Set(managing.map((source) => source.identityConnectionId))].flatMap(
                (id) => connectionRef(id) ?? [],
              ),
              fields: idpManagedFields,
            },
      requiresSso: requiresSso(state),
    }
  })
}

/** The org's members by email, one page at a time. `q` matches part of the email or name; `role: 'admin'` keeps those with an admin grant. */
export const listMembers = async (
  database: QueryableDatabase,
  { q, role, after, limit }: { q?: string; role?: 'admin'; after?: string; limit: number },
): Promise<Page<MemberView>> => {
  const pattern = q ? `%${escapeLike(q)}%` : null
  const rows = await selectMemberships(
    database,
    pattern ? or(ilike(user.email, pattern), ilike(user.name, pattern)) : undefined,
    role
      ? inArray(
          orgMembership.id,
          database
            .select({ id: memberRoleGrant.membershipId })
            .from(memberRoleGrant)
            .where(and(eq(memberRoleGrant.orgId, getCurrentOrganizationId()), eq(memberRoleGrant.role, adminRole))),
        )
      : undefined,
    after ? gt(user.email, after) : undefined,
  )
    .orderBy(asc(user.email))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.email])
  return { items: await toMemberViews(database, page.items), nextCursor: page.nextCursor }
}

/** One member's admin view. */
export const getMember = async (database: QueryableDatabase, userId: string) => {
  const [view] = await toMemberViews(database, await selectMemberships(database, eq(orgMembership.userId, userId)))
  if (!view) {
    throw memberNotFound()
  }
  return view
}

/** The members who can act as admin now: they have access and a local or bootstrap grant of `admin`. */
export const listAdmins = async (database: QueryableDatabase) => {
  const granted = await database
    .select({ membershipId: memberRoleGrant.membershipId })
    .from(memberRoleGrant)
    .where(and(eq(memberRoleGrant.orgId, getCurrentOrganizationId()), eq(memberRoleGrant.role, adminRole)))
  if (granted.length === 0) {
    return []
  }
  const rows = await selectMemberships(
    database,
    inArray(
      orgMembership.id,
      granted.map((row) => row.membershipId),
    ),
  )
  const views = await toMemberViews(database, rows)
  return views.filter((view) => view.access.allowed && view.roles.some(({ role }) => role === adminRole))
}

export type BreakGlassStatus = { allAdminsIdpManaged: boolean; adminCount: number; localAdminCount: number }

/**
 * Whether every admin depends on the IdP to sign in. A local admin is one who can sign in by email
 * code while the IdP is down: no IdP requires SSO of them, so a SCIM-only connection still counts.
 */
export const getBreakGlassStatus = async (database: QueryableDatabase): Promise<BreakGlassStatus> => {
  const admins = await listAdmins(database)
  const localAdminCount = admins.filter((admin) => !admin.requiresSso).length
  return { allAdminsIdpManaged: localAdminCount === 0, adminCount: admins.length, localAdminCount }
}

/**
 * For a change that can take admin away: `warning: 'NO_LOCAL_ADMIN'` when it left no admin who can
 * sign in without the IdP. The change stands either way; only shared hosting would refuse it.
 */
export const breakGlassWarning = async (database: QueryableDatabase) =>
  (await getBreakGlassStatus(database)).allAdminsIdpManaged ? { warning: 'NO_LOCAL_ADMIN' as const } : {}

/**
 * Take a transaction-scoped lock on the org's admin set, so two changes that each leave the other
 * admin standing can't both commit. Take it before reading the admins.
 */
export const lockAdminSet = (tx: QueryableDatabase) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`admin-set:${getCurrentOrganizationId()}`}))`)

/** Refuse a change that would take away the only admin who can still act: 409 `LAST_ADMIN`. */
export const assertNotLastAdmin = async (tx: QueryableDatabase, userId: string) => {
  const admins = await listAdmins(tx)
  if (admins.length === 1 && admins[0].userId === userId) {
    throw new APIError('CONFLICT', { message: 'The organization needs at least one admin', code: 'LAST_ADMIN' })
  }
}

const findMembership = async (database: QueryableDatabase, userId: string) => {
  const [row] = await selectMemberships(database, eq(orgMembership.userId, userId))
  if (!row) {
    throw memberNotFound()
  }
  return row
}

/**
 * Block a member. The block outranks every IdP grant: sign-in, API keys, sync and WebSockets are
 * refused from the commit on. Their sessions are deleted; devices and API keys stay, so unblocking
 * is seamless. An admin can't block themselves, nor the last admin. Blocking someone already blocked
 * changes nothing.
 */
export const blockMember = async (
  database: typeof DbType,
  { userId, actorId, reason }: { userId: string; actorId: string; reason?: string },
) => {
  if (userId === actorId) {
    throw new APIError('CONFLICT', { message: 'Admins cannot block themselves', code: 'BLOCK_SELF' })
  }
  await database.transaction(async (tx) => {
    await lockAdminSet(tx)
    await assertNotLastAdmin(tx, userId)
    const membership = await findMembership(tx, userId)
    const [blocked] = await tx
      .update(orgMembership)
      .set({ blockedAt: new Date(), blockedBy: actorId, blockReason: reason ?? null })
      .where(and(eq(orgMembership.id, membership.membershipId), isNull(orgMembership.blockedAt)))
      .returning()
    if (!blocked) {
      return
    }
    // Deleted here rather than through Better Auth, so its session hooks don't record them.
    const sessions = await tx.delete(session).where(eq(session.userId, userId)).returning()
    const actor = { type: 'user', id: actorId } as const
    for (const { id } of sessions) {
      await insertAuditEvent(tx, {
        action: 'auth.session_revoked',
        outcome: 'success',
        actor,
        target: { type: 'user', id: userId },
        metadata: { sessionId: id, reason: 'member_blocked' },
      })
    }
    await insertAuditEvent(tx, {
      action: 'member.blocked',
      outcome: 'success',
      actor,
      target: { type: 'user', id: userId },
      metadata: { sessionsRevoked: sessions.length },
    })
  })
}

/** Lift a member's block. Access then follows their sources again: an IdP that deprovisioned them still wins. */
export const unblockMember = async (
  database: typeof DbType,
  { userId, actorId }: { userId: string; actorId: string },
) => {
  await database.transaction(async (tx) => {
    const membership = await findMembership(tx, userId)
    const [unblocked] = await tx
      .update(orgMembership)
      .set({ blockedAt: null, blockedBy: null, blockReason: null })
      .where(and(eq(orgMembership.id, membership.membershipId), isNotNull(orgMembership.blockedAt)))
      .returning()
    if (unblocked) {
      await insertAuditEvent(tx, {
        action: 'member.unblocked',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'user', id: userId },
      })
    }
  })
}

type AssignableRole = (typeof assignableRoles)[number]

/** Grant a member a role locally. It stays until an admin revokes it, whatever an IdP does. */
export const grantMemberRole = async (
  database: typeof DbType,
  { userId, role, actorId }: { userId: string; role: AssignableRole; actorId: string },
) => {
  await database.transaction(async (tx) => {
    const membership = await findMembership(tx, userId)
    const [granted] = await tx
      .insert(memberRoleGrant)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        membershipId: membership.membershipId,
        role,
        source: 'local',
        grantedBy: actorId,
      })
      .onConflictDoNothing()
      .returning()
    if (granted) {
      await insertAuditEvent(tx, {
        action: 'member.role_granted',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'user', id: userId },
        metadata: { role },
      })
    }
  })
}

/** Revoke a member's local grant of a role, the bootstrap admin's included. Refused for the last admin. */
export const revokeMemberRole = async (
  database: typeof DbType,
  { userId, role, actorId }: { userId: string; role: AssignableRole; actorId: string },
) => {
  await database.transaction(async (tx) => {
    if (role === adminRole) {
      await lockAdminSet(tx)
      await assertNotLastAdmin(tx, userId)
    }
    const membership = await findMembership(tx, userId)
    const [revoked] = await tx
      .delete(memberRoleGrant)
      .where(and(eq(memberRoleGrant.membershipId, membership.membershipId), eq(memberRoleGrant.role, role)))
      .returning()
    if (!revoked) {
      throw new APIError('NOT_FOUND', { message: 'The member does not hold this role', code: 'MEMBER_ROLE_NOT_FOUND' })
    }
    await insertAuditEvent(tx, {
      action: 'member.role_revoked',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'user', id: userId },
      metadata: { role, source: revoked.source },
    })
  })
}

/**
 * Change a member's name, email or both. Refused while an IdP manages them: it mirrors both, and
 * would overwrite the edit. A new email is stored normalized and unverified, so the member proves
 * it at their next email-code sign-in.
 */
export const updateMemberProfile = async (
  database: typeof DbType,
  { userId, name, email, actorId }: { userId: string; name?: string; email?: string; actorId: string },
) => {
  await database.transaction(async (tx) => {
    // Locked before the old email is read, so concurrent edits each record the address they replaced.
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('update')
    const membership = await findMembership(tx, userId)
    const [view] = await toMemberViews(tx, [membership])
    const newEmail = email === undefined ? undefined : normalizeEmail(email)
    const changes = {
      ...(name !== undefined && name !== membership.name && { name }),
      ...(newEmail !== undefined && newEmail !== membership.email && { email: newEmail }),
    }
    const fields = Object.keys(changes)
    // The IdP guard looks at what the request supplied; the no-op check below, at what changed.
    const suppliesIdpField = name !== undefined || email !== undefined
    if (view.idpManaged && suppliesIdpField) {
      throw new APIError('CONFLICT', {
        message: 'An identity provider manages this field; change it there',
        code: 'FIELD_MANAGED_BY_IDP',
        field: name !== undefined ? 'name' : 'email',
        managedBy: view.idpManaged.connections.map((connection) => connection.id),
      })
    }
    if (fields.length === 0) {
      return
    }
    await tx
      .update(user)
      .set({ ...changes, ...(changes.email && { emailVerified: false }) })
      .where(eq(user.id, userId))
    await insertAuditEvent(tx, {
      action: 'member.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'user', id: userId },
      metadata: { fields },
      ...(changes.email && { changes: { email: { from: membership.email, to: changes.email } } }),
    })
  })
}

const memberLinkNotFound = () =>
  new APIError('NOT_FOUND', { message: 'The member has no link to this connection', code: 'MEMBER_LINK_NOT_FOUND' })

/**
 * Detach a member from one connection, so their other sources and local grants decide their access
 * again. Deletes their `scim` and `sso` sources on it, their account on its SSO side, and the SCIM
 * plugin's tombstone for them, so a later SCIM create of the same identity goes through linking
 * instead of relinking silently. Only a `scim` source the IdP deleted, or one the access check
 * ignores, can go: an active one still vouches for the member, and a suspended one keeps the IdP's
 * record, which a reactivation would bring back.
 */
export const detachMemberLink = async (
  database: typeof DbType,
  { userId, identityConnectionId, actorId }: { userId: string; identityConnectionId: string; actorId: string },
) => {
  // Their `sso` source on a retired SCIM side may be what admits them.
  if (userId === actorId) {
    throw new APIError('CONFLICT', { message: 'Admins cannot detach their own link', code: 'DETACH_SELF' })
  }
  await database.transaction(async (tx) => {
    const membership = await findMembership(tx, userId)
    const [connection] = await tx
      .select({
        id: identityConnection.id,
        status: identityConnection.status,
        scimConnectionId: identityConnection.scimConnectionId,
        providerId: ssoProvider.providerId,
      })
      .from(identityConnection)
      .leftJoin(ssoProvider, eq(ssoProvider.id, identityConnection.ssoProviderId))
      .where(
        and(eq(identityConnection.id, identityConnectionId), eq(identityConnection.orgId, getCurrentOrganizationId())),
      )
    if (!connection) {
      throw memberLinkNotFound()
    }
    // Before the sources, in the order a SCIM create that consumes the tombstone takes them, so the
    // two don't deadlock. The plugin reads the tombstone before its transaction, though: a create
    // that read it before this commits still links to the member, and then holds a live source.
    const tombstones = connection.scimConnectionId
      ? await tx
          .delete(scimIdentityTombstone)
          .where(
            and(
              eq(scimIdentityTombstone.connectionId, connection.scimConnectionId),
              eq(scimIdentityTombstone.userId, userId),
            ),
          )
          .returning()
      : []
    const onConnection = and(
      eq(membershipSource.membershipId, membership.membershipId),
      eq(membershipSource.identityConnectionId, connection.id),
    )
    const sources = await tx
      .select({
        id: membershipSource.id,
        kind: membershipSource.kind,
        status: membershipSource.status,
        identityConnectionId: membershipSource.identityConnectionId,
      })
      .from(membershipSource)
      .where(onConnection)
      .for('update')
    const scimSource = sources.find((source) => source.kind === 'scim')
    if (!scimSource) {
      if (sources.length === 0) {
        throw memberLinkNotFound()
      }
      throw new APIError('CONFLICT', {
        message: 'No identity provider manages this member through this connection',
        code: 'LINK_NOT_DETACHABLE',
      })
    }
    const counted = isCountedSource(scimSource, new Map([[connection.id, connection.status]]))
    if (counted && scimSource.status === 'active') {
      throw new APIError('CONFLICT', {
        message: 'The identity provider still vouches for this member; remove them there first',
        code: 'LINK_SOURCE_ACTIVE',
      })
    }
    if (counted && scimSource.status === 'suspended') {
      throw new APIError('CONFLICT', {
        message: 'The identity provider keeps a record of this member; delete the user in the identity provider first',
        code: 'LINK_SOURCE_SUSPENDED',
      })
    }
    // The `for update` above keeps the checked status from changing before this delete. An `sso`
    // source the connection admitted before it had SCIM is no local grant either.
    const deleted = await tx.delete(membershipSource).where(onConnection).returning()
    const accounts = connection.providerId
      ? await tx
          .delete(account)
          .where(and(eq(account.userId, userId), eq(account.providerId, connection.providerId)))
          .returning()
      : []
    await insertAuditEvent(tx, {
      action: 'link.detached',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'user', id: userId },
      connectionId: connection.id,
      metadata: {
        sourceStatus: scimSource.status,
        kinds: deleted.map((source) => source.kind).sort(),
        accountsRemoved: accounts.length,
        tombstoneCleared: tombstones.length > 0,
      },
    })
  })
}
