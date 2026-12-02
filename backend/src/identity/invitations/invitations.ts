/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  groupRoleMapping,
  invitation,
  invitationLocalGroup,
  localGroup,
  localGroupMember,
  memberRoleGrant,
  type membershipSourceKinds,
  orgMembership,
  user,
} from '@/db/schema'
import { normalizeEmail } from '@/lib/email'
import type { AppLocale } from '@shared/i18n/locales'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { AuthAdapter } from '../access'
import { AdmissionError } from '../admission-error'
import { type AuditEventInput, createAuditEvent, insertAuditEvent, recordFailedAttempt } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { groupNotFound } from '../admin/groups'
import { findOrgDomainForEmail, getOrgDomainForEmail, isClaimedDomain } from '../domains'
import { type InvitationHoldReason, invitationHoldReason } from '../linking'
import type { SignIn } from '../sign-in'
import {
  adminRole,
  type AssignableRole,
  assignableRoles,
  getMemberAuthorization,
  holdsAdminThroughAdapter,
} from '../roles'
import { sendInvitationEmail as defaultSendInvitationEmail } from './email'

/** How long an invitation stays usable. The email says "one week", so change both together. */
export const invitationTtlMs = 7 * 24 * 60 * 60 * 1000

/** The most local groups one invitation can carry: the route's limit, and what acceptance reads. */
export const maxInvitationGroups = 100

/** What admission reads from an `invitation` row. */
export type InvitationRow = {
  id: string
  email: string
  status: 'pending' | 'in_review' | 'accepted' | 'revoked'
  expiresAt: Date
  idpOverride: boolean
  proposedRole: string | null
  name: string | null
  invitedBy: string | null
}

/** What accepting an invitation grants, once the inviter's admin is checked (see `consumeInvitation`). */
export type AcceptedInvitation = {
  id: string
  name: string | null
  invitedBy: string | null
  role: AssignableRole | null
  localGroupIds: string[]
}

const isAssignableRole = (role: string | null): role is AssignableRole =>
  assignableRoles.some((assignable) => assignable === role)

/** Only this hash is stored; the token itself exists only in the invitation email's link. */
export const hashInvitationToken = (token: string) => createHash('sha256').update(token).digest('hex')

/**
 * Whether an invitation can still admit: pending, unexpired, and not on a domain an IdP claims
 * unless an admin overrode that when inviting. The claim is checked now, not only at creation, so
 * a domain claimed after the invitation was sent closes it.
 */
export const isUsableInvitation = (row: InvitationRow, domainClaimed: boolean, now = new Date()) =>
  row.status === 'pending' && row.expiresAt > now && (row.idpOverride || !domainClaimed)

const pendingInvitationWhere = (email: string) =>
  and(eq(invitation.orgId, getCurrentOrganizationId()), eq(invitation.email, email), eq(invitation.status, 'pending'))

/** Whether a usable invitation exists for this address. The waitlist gate asks; `consumeInvitation` admits. */
export const hasUsableInvitation = async (database: QueryableDatabase, email: string) => {
  const recipient = normalizeEmail(email)
  const [row] = await database.select().from(invitation).where(pendingInvitationWhere(recipient))
  return Boolean(row && isUsableInvitation(row, isClaimedDomain(await getOrgDomainForEmail(database, recipient))))
}

/** How someone joined while their invitation was pending: by its email code (`invitation`), or another way. */
export type JoinedVia = {
  kind: (typeof membershipSourceKinds)[number]
  identityConnectionId: string | null
}

/** Who the invitation's events name as acting: the person signing in, or the SCIM connection that provisioned them. */
export type InvitationEventActor = Pick<AuditEventInput, 'actor' | 'credentialId'>

const findPendingInvitation = (adapter: AuthAdapter, email: string) =>
  adapter.findOne<InvitationRow>({
    model: 'invitation',
    where: [
      { field: 'orgId', value: getCurrentOrganizationId() },
      { field: 'email', value: normalizeEmail(email) },
      { field: 'status', value: 'pending' },
    ],
  })

/**
 * Accept a pending invitation for `userId`, inside the sign-in or SCIM transaction. The
 * status-guarded update makes it single use: when the row is no longer pending, it was consumed
 * elsewhere and this returns null. Otherwise it returns what accepting grants. Admin, whether as the
 * role or through a group that maps to it, is granted only while the inviter still holds admin with
 * access (a deleted inviter is null); otherwise it is dropped and `invitation.accepted` says so.
 * Every path writes that event in one shape: `via`, `userId` and `reviewed` in its metadata, and the
 * connection the person came through, if any, in its `connectionId`.
 */
const acceptPendingInvitation = async (
  adapter: AuthAdapter,
  row: InvitationRow,
  { userId, via, audit }: { userId: string; via: JoinedVia; audit: InvitationEventActor },
): Promise<AcceptedInvitation | null> => {
  const accepted = await adapter.update<InvitationRow>({
    model: 'invitation',
    where: [
      { field: 'id', value: row.id },
      { field: 'status', value: 'pending' },
    ],
    update: { status: 'accepted', acceptedByUserId: userId, acceptedAt: new Date() },
  })
  if (!accepted) {
    return null
  }
  const localGroupIds = (
    await adapter.findMany<{ localGroupId: string }>({
      model: 'invitationLocalGroup',
      where: [{ field: 'invitationId', value: row.id }],
      limit: maxInvitationGroups,
    })
  ).map((group) => group.localGroupId)
  const adminGroupIds =
    localGroupIds.length === 0
      ? []
      : (
          await adapter.findMany<{ localGroupId: string }>({
            model: 'groupRoleMapping',
            where: [
              { field: 'localGroupId', operator: 'in', value: localGroupIds },
              { field: 'role', value: adminRole },
            ],
            limit: maxInvitationGroups,
          })
        ).map((mapping) => mapping.localGroupId)
  const role = isAssignableRole(row.proposedRole) ? row.proposedRole : null
  const grantsAdmin = role !== null || adminGroupIds.length > 0
  const skipsAdmin = grantsAdmin && !(row.invitedBy && (await holdsAdminThroughAdapter(adapter, row.invitedBy)))
  const skipped = skipsAdmin && {
    invitedBy: row.invitedBy,
    roleSkipped: 'inviter_not_admin',
    skippedLocalGroupIds: adminGroupIds,
  }
  await createAuditEvent(adapter, {
    action: 'invitation.accepted',
    outcome: 'success',
    ...audit,
    target: { type: 'invitation', id: row.id },
    connectionId: via.identityConnectionId,
    metadata: { via: via.kind, userId, reviewed: false, ...skipped },
  })
  return {
    id: row.id,
    name: row.name,
    invitedBy: row.invitedBy,
    role: skipsAdmin ? null : role,
    localGroupIds: skipsAdmin ? localGroupIds.filter((id) => !adminGroupIds.includes(id)) : localGroupIds,
  }
}

/**
 * Accept the usable invitation for a signing-in user's address, inside the sign-in transaction.
 * Null when there is none, or it was consumed meanwhile; see `acceptPendingInvitation`.
 */
export const consumeInvitation = async (
  adapter: AuthAdapter,
  { id: userId, email }: { id: string; email: string },
): Promise<AcceptedInvitation | null> => {
  const row = await findPendingInvitation(adapter, email)
  if (!row || !isUsableInvitation(row, isClaimedDomain(await findOrgDomainForEmail(adapter, normalizeEmail(email))))) {
    return null
  }
  return acceptPendingInvitation(adapter, row, {
    userId,
    via: { kind: 'invitation', identityConnectionId: null },
    audit: { actor: { type: 'user', id: userId } },
  })
}

/**
 * Settle the pending, unexpired invitation of someone who just joined another way (SSO, SCIM or
 * the bootstrap admin grant), in the same transaction. When the way they came vouches for the
 * address (`holdReason` is null, see `invitationHoldReason`), the invitation applies at once, as an
 * email-code sign-in would apply it. Otherwise it waits in the review queue as `in_review`, naming
 * who joined, how, and why it waits, until an admin applies or dismisses it.
 */
export const settlePendingInvitation = async (
  adapter: AuthAdapter,
  {
    userId,
    email,
    membershipId,
    via,
    holdReason,
    audit,
  }: {
    userId: string
    email: string
    membershipId: string
    via: JoinedVia
    holdReason: InvitationHoldReason | null
    audit: InvitationEventActor
  },
) => {
  const row = await findPendingInvitation(adapter, email)
  if (!row || row.expiresAt <= new Date()) {
    return
  }
  if (!holdReason) {
    const accepted = await acceptPendingInvitation(adapter, row, { userId, via, audit })
    if (accepted) {
      await applyInvitation(adapter, accepted, { membershipId, userId, audit })
    }
    return
  }
  const held = await adapter.update({
    model: 'invitation',
    where: [
      { field: 'id', value: row.id },
      { field: 'status', value: 'pending' },
    ],
    update: {
      status: 'in_review',
      joinedUserId: userId,
      joinedVia: via.kind,
      joinedConnectionId: via.identityConnectionId,
      heldReason: holdReason,
    },
  })
  if (held) {
    await createAuditEvent(adapter, {
      action: 'invitation.held_for_review',
      outcome: 'success',
      ...audit,
      target: { type: 'invitation', id: row.id },
      connectionId: via.identityConnectionId,
      metadata: { via: via.kind, userId, heldReason: holdReason },
    })
  }
}

/**
 * Settle a pending invitation for someone an SSO sign-in just admitted, by the link rules of its
 * connection (`invitationHoldReason`). Only an SSO sign-in settles here: an email-code sign-in has
 * its own rule, so a bootstrap admin who signs in by email code leaves their invitation pending.
 */
export const settleInvitationAtSignIn = async (
  adapter: AuthAdapter,
  { user, ssoConnection, idpDeniedEmailVerified }: SignIn,
  membershipId: string,
  kind: JoinedVia['kind'],
) => {
  if (!ssoConnection) {
    return
  }
  await settlePendingInvitation(adapter, {
    userId: user.id,
    email: user.email,
    membershipId,
    via: { kind, identityConnectionId: ssoConnection.id },
    holdReason: await invitationHoldReason(adapter, {
      email: user.email,
      identityConnectionId: ssoConnection.id,
      scim: ssoConnection.requiresScimRecord,
      idpDeniedEmailVerified,
    }),
    audit: { actor: { type: 'user', id: user.id } },
  })
}

/**
 * Give a member an accepted invitation admitted what it grants: its role, its local groups (a
 * group deleted since is gone from the list), and its name when the user has none yet. Each grant
 * is audited as `audit` acting (the person, or the SCIM connection that provisioned them), naming
 * the invitation and the inviter. Runs in the sign-in or SCIM transaction, right after the
 * membership is created.
 */
export const applyInvitation = async (
  adapter: AuthAdapter,
  { id: invitationId, name, invitedBy, role, localGroupIds }: AcceptedInvitation,
  { membershipId, userId, audit }: { membershipId: string; userId: string; audit: InvitationEventActor },
) => {
  const orgId = getCurrentOrganizationId()
  // The bootstrap admin grant may have given it already.
  const existingGrant =
    role &&
    (await adapter.findOne({
      model: 'memberRoleGrant',
      where: [
        { field: 'membershipId', value: membershipId },
        { field: 'role', value: role },
      ],
    }))
  if (role && !existingGrant) {
    await adapter.create({
      model: 'memberRoleGrant',
      data: { orgId, membershipId, role, source: 'local', grantedBy: invitedBy },
    })
    await createAuditEvent(adapter, {
      action: 'member.role_granted',
      outcome: 'success',
      ...audit,
      target: { type: 'user', id: userId },
      metadata: { role, invitationId, invitedBy },
    })
  }
  for (const localGroupId of localGroupIds) {
    await adapter.create({
      model: 'localGroupMember',
      data: { orgId, localGroupId, membershipId, addedBy: invitedBy },
    })
    await createAuditEvent(adapter, {
      action: 'local_group.member_added',
      outcome: 'success',
      ...audit,
      target: { type: 'local_group', id: localGroupId },
      metadata: { userId, invitationId, invitedBy },
    })
  }
  // Only into an empty name: an email-code sign-up starts with none, and the person can change it.
  if (name) {
    await adapter.update({
      model: 'user',
      where: [
        { field: 'id', value: userId },
        { field: 'name', value: '' },
      ],
      update: { name },
    })
  }
}

/** The invitation a token opens, for the accept screen. Null unless it is still usable. */
export const getInvitationByToken = async (database: QueryableDatabase, token: string) => {
  const [row] = await database
    .select()
    .from(invitation)
    .where(and(eq(invitation.orgId, getCurrentOrganizationId()), eq(invitation.tokenHash, hashInvitationToken(token))))
  if (!row || !isUsableInvitation(row, isClaimedDomain(await getOrgDomainForEmail(database, row.email)))) {
    return null
  }
  return { email: row.email, expiresAt: row.expiresAt }
}

const isMember = async (database: QueryableDatabase, email: string) => {
  const [row] = await database
    .select({ id: orgMembership.id })
    .from(orgMembership)
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(and(eq(orgMembership.orgId, getCurrentOrganizationId()), eq(user.email, email)))
  return Boolean(row)
}

const revokePending = async (tx: QueryableDatabase, email: string, revokedBy: string) => {
  const revoked = await tx
    .update(invitation)
    .set({ status: 'revoked', revokedAt: new Date(), revokedBy })
    .where(pendingInvitationWhere(email))
    .returning()
  for (const { id } of revoked) {
    await insertAuditEvent(tx, {
      action: 'invitation.revoked',
      outcome: 'success',
      actor: { type: 'user', id: revokedBy },
      target: { type: 'invitation', id },
    })
  }
  return revoked
}

/**
 * Of `groupIds`, the ones that map to admin. Refuses with `GROUP_NOT_FOUND` unless every id is a
 * local group of the org.
 */
const adminMappedGroupIds = async (tx: QueryableDatabase, orgId: string, groupIds: string[]) => {
  const groups = await tx
    .select({ id: localGroup.id })
    .from(localGroup)
    .where(and(eq(localGroup.orgId, orgId), inArray(localGroup.id, groupIds)))
  if (groups.length !== groupIds.length) {
    throw groupNotFound()
  }
  const mappings = await tx
    .select({ localGroupId: groupRoleMapping.localGroupId })
    .from(groupRoleMapping)
    .where(and(inArray(groupRoleMapping.localGroupId, groupIds), eq(groupRoleMapping.role, adminRole)))
  return mappings.flatMap((mapping) => (mapping.localGroupId ? [mapping.localGroupId] : []))
}

/**
 * Invite one address to the current org and email it a single-use link. An address on a domain an
 * IdP connection claims is refused, and the refusal audited, unless `idpOverride` is set; using
 * the override is audited too. Inviting an address again revokes its pending invitation, because
 * a hashed token can't be resent. `locale` is the language of the email. `role`, `localGroupIds`
 * and `name` are what accepting it grants (see `consumeInvitation`); each group must be the org's.
 * The audit event names the groups that map to admin, since they grant it as the role does.
 */
export const createInvitation = async (
  database: typeof DbType,
  {
    email,
    invitedBy,
    idpOverride = false,
    locale,
    name,
    role,
    localGroupIds = [],
  }: {
    email: string
    invitedBy: string
    idpOverride?: boolean
    locale: AppLocale
    name?: string
    role?: AssignableRole
    localGroupIds?: string[]
  },
  sendInvitationEmail = defaultSendInvitationEmail,
) => {
  const recipient = normalizeEmail(email)
  if (await isMember(database, recipient)) {
    throw new AdmissionError('ALREADY_MEMBER')
  }
  const orgDomain = await getOrgDomainForEmail(database, recipient)
  const claimed = isClaimedDomain(orgDomain)
  if (claimed && !idpOverride) {
    await recordFailedAttempt(database, {
      action: 'invitation.created',
      outcome: 'denied',
      reason: 'DOMAIN_CLAIMED_BY_IDP',
      actor: { type: 'user', id: invitedBy },
      target: { type: 'org_domain', id: orgDomain?.id },
      connectionId: orgDomain?.claimedByConnectionId,
    })
    throw new AdmissionError('DOMAIN_CLAIMED_BY_IDP')
  }

  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const groupIds = [...new Set(localGroupIds)]
  const orgId = getCurrentOrganizationId()
  const created = await database.transaction(async (tx) => {
    const adminLocalGroupIds = groupIds.length === 0 ? [] : await adminMappedGroupIds(tx, orgId, groupIds)
    await revokePending(tx, recipient, invitedBy)
    const [row] = await tx
      .insert(invitation)
      .values({
        id: crypto.randomUUID(),
        orgId,
        email: recipient,
        tokenHash: hashInvitationToken(token),
        expiresAt: new Date(Date.now() + invitationTtlMs),
        // Recorded only when the domain is claimed, the one case the override changes anything.
        idpOverride: claimed,
        invitedBy,
        proposedRole: role ?? null,
        name: name?.trim() || null,
      })
      .returning()
    if (groupIds.length > 0) {
      await tx.insert(invitationLocalGroup).values(
        groupIds.map((localGroupId) => ({
          id: crypto.randomUUID(),
          orgId: row.orgId,
          invitationId: row.id,
          localGroupId,
        })),
      )
    }
    const event = { actor: { type: 'user', id: invitedBy }, target: { type: 'invitation', id: row.id } } as const
    await insertAuditEvent(tx, {
      action: 'invitation.created',
      outcome: 'success',
      ...event,
      ...((role || groupIds.length > 0) && {
        metadata: { role: role ?? null, localGroupIds: groupIds, adminLocalGroupIds },
      }),
    })
    if (claimed) {
      await insertAuditEvent(tx, {
        action: 'invitation.override_used',
        outcome: 'success',
        ...event,
        connectionId: orgDomain?.claimedByConnectionId,
        metadata: { orgDomainId: orgDomain?.id },
      })
    }
    return row
  })

  await sendInvitationEmail({ email: recipient, inviteUrl: `${getSettings().appUrl}/invite/${token}`, locale })
  return created
}

/**
 * Revoke a pending invitation, or dismiss one waiting in review: its grants never apply, and the
 * member who joined stays as they are. One route serves both, so Dismiss is a revoke. The dismiss
 * is one status-guarded update, so it never wins over an Apply that got there first.
 */
export const revokeInvitation = async (
  database: typeof DbType,
  { invitationId, revokedBy }: { invitationId: string; revokedBy: string },
) =>
  database.transaction(async (tx) => {
    const ofThisOrg = and(eq(invitation.orgId, getCurrentOrganizationId()), eq(invitation.id, invitationId))
    const [dismissed] = await tx
      .update(invitation)
      .set({ status: 'revoked', revokedAt: new Date(), revokedBy })
      .where(and(ofThisOrg, eq(invitation.status, 'in_review')))
      .returning()
    if (dismissed) {
      await insertAuditEvent(tx, {
        action: 'invitation.revoked',
        outcome: 'success',
        actor: { type: 'user', id: revokedBy },
        target: { type: 'invitation', id: invitationId },
        connectionId: dismissed.joinedConnectionId,
        metadata: { reason: 'dismissed_review' },
      })
      return
    }
    const [row] = await tx
      .select({ email: invitation.email })
      .from(invitation)
      .where(and(ofThisOrg, eq(invitation.status, 'pending')))
    if (!row) {
      throw new AdmissionError('INVITATION_NOT_FOUND')
    }
    await revokePending(tx, row.email, revokedBy)
  })

/**
 * Apply an invitation waiting in review to the member who joined: its role, its groups (one
 * deleted since is gone) and its name when they have none. The applying admin grants it, so the
 * inviter isn't checked again, and every grant is audited as theirs. Works whatever `expires_at`
 * says; refused with `INVITATION_MEMBER_UNAVAILABLE` once that member is gone or has no access.
 */
export const applyReviewedInvitation = async (
  { adapter, database }: { adapter: AuthAdapter; database: typeof DbType },
  { invitationId, actorId }: { invitationId: string; actorId: string },
) => {
  const orgId = getCurrentOrganizationId()
  const inReview = and(eq(invitation.orgId, orgId), eq(invitation.id, invitationId), eq(invitation.status, 'in_review'))
  const [row] = await database.select().from(invitation).where(inReview)
  if (!row) {
    throw new AdmissionError('INVITATION_NOT_FOUND')
  }
  // Read before the transaction: the adapter's reads would wait on it under PGlite.
  const joined = row.joinedUserId ? await getMemberAuthorization({ adapter, database }, row.joinedUserId) : null
  if (!row.joinedUserId || !joined?.access.allowed) {
    throw new AdmissionError('INVITATION_MEMBER_UNAVAILABLE')
  }
  const userId = row.joinedUserId
  await database.transaction(async (tx) => {
    const [accepted] = await tx
      .update(invitation)
      .set({ status: 'accepted', acceptedByUserId: userId, acceptedAt: new Date() })
      .where(inReview)
      .returning()
    if (!accepted) {
      throw new AdmissionError('INVITATION_NOT_FOUND')
    }
    // A block that landed since the access check stops it too.
    const [membership] = await tx
      .select({ id: orgMembership.id })
      .from(orgMembership)
      .where(and(eq(orgMembership.orgId, orgId), eq(orgMembership.userId, userId), isNull(orgMembership.blockedAt)))
    if (!membership) {
      throw new AdmissionError('INVITATION_MEMBER_UNAVAILABLE')
    }
    const actor = { type: 'user', id: actorId } as const
    if (isAssignableRole(row.proposedRole)) {
      const [granted] = await tx
        .insert(memberRoleGrant)
        .values({
          id: crypto.randomUUID(),
          orgId,
          membershipId: membership.id,
          role: row.proposedRole,
          source: 'local',
          grantedBy: actorId,
        })
        .onConflictDoNothing()
        .returning()
      if (granted) {
        await insertAuditEvent(tx, {
          action: 'member.role_granted',
          outcome: 'success',
          actor,
          target: { type: 'user', id: userId },
          metadata: { role: row.proposedRole, invitationId },
        })
      }
    }
    const groups = await tx
      .select({ localGroupId: invitationLocalGroup.localGroupId })
      .from(invitationLocalGroup)
      .where(eq(invitationLocalGroup.invitationId, invitationId))
    for (const { localGroupId } of groups) {
      const [added] = await tx
        .insert(localGroupMember)
        .values({ id: crypto.randomUUID(), orgId, localGroupId, membershipId: membership.id, addedBy: actorId })
        .onConflictDoNothing()
        .returning()
      if (added) {
        await insertAuditEvent(tx, {
          action: 'local_group.member_added',
          outcome: 'success',
          actor,
          target: { type: 'local_group', id: localGroupId },
          metadata: { userId, invitationId },
        })
      }
    }
    if (row.name) {
      await tx
        .update(user)
        .set({ name: row.name })
        .where(and(eq(user.id, userId), eq(user.name, '')))
    }
    await insertAuditEvent(tx, {
      action: 'invitation.accepted',
      outcome: 'success',
      actor,
      target: { type: 'invitation', id: invitationId },
      connectionId: row.joinedConnectionId,
      metadata: { via: row.joinedVia, userId, reviewed: true },
    })
  })
}
