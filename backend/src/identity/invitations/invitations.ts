/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import {
  invitation,
  invitationLocalGroup,
  type invitationStatuses,
  type membershipSourceKinds,
  orgMembership,
  user,
} from '@/db/schema'
import { normalizeEmail } from '@/lib/email'
import type { AppLocale } from '@shared/i18n/locales'
import { and, eq, inArray } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { AuthAdapter } from '../access'
import { AdmissionError } from '../admission-error'
import { type AuditEventInput, createAuditEvent, insertAuditEvent, recordFailedAttempt } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { findGroup } from '../admin/groups'
import { findOrgDomainForEmail, getOrgDomainForEmail, isClaimedDomain } from '../domains'
import { type InvitationHoldReason, invitationHoldReason } from '../linking'
import { getMemberAuthorization } from '../roles'
import type { SignIn } from '../sign-in'
import { sendInvitationEmail as defaultSendInvitationEmail } from './email'

/** How long an invitation stays usable. The email says "one week", so change both together. */
export const invitationTtlMs = 7 * 24 * 60 * 60 * 1000

/** What admission reads from an `invitation` row. */
export type InvitationRow = {
  id: string
  email: string
  status: (typeof invitationStatuses)[number]
  expiresAt: Date
  idpOverride: boolean
}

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

/** Open invitations for an address: pending, or in review. Re-inviting closes both. */
const openInvitationWhere = (email: string) =>
  and(
    eq(invitation.orgId, getCurrentOrganizationId()),
    eq(invitation.email, email),
    inArray(invitation.status, ['pending', 'in_review']),
  )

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

/** The org's pending invitation for `email`, or null. */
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
 * elsewhere and this returns null. Returns the invitation id otherwise. Every path writes
 * `invitation.accepted` in one shape: `via`, `userId` and `reviewed` in its metadata, and the
 * connection the person came through, if any, in its `connectionId`.
 */
const acceptPendingInvitation = async (
  adapter: AuthAdapter,
  row: InvitationRow,
  { userId, via, audit }: { userId: string; via: JoinedVia; audit: InvitationEventActor },
): Promise<string | null> => {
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
  await createAuditEvent(adapter, {
    action: 'invitation.accepted',
    outcome: 'success',
    ...audit,
    target: { type: 'invitation', id: row.id },
    connectionId: via.identityConnectionId,
    metadata: { via: via.kind, userId, reviewed: false },
  })
  return row.id
}

/**
 * Accept the usable invitation for a signing-in user's address, inside the sign-in transaction.
 * Null when there is none, or it was consumed meanwhile; see `acceptPendingInvitation`.
 */
export const consumeInvitation = async (
  adapter: AuthAdapter,
  { id: userId, email }: { id: string; email: string },
): Promise<string | null> => {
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
  if (!row || !isUsableInvitation(row, isClaimedDomain(await findOrgDomainForEmail(adapter, normalizeEmail(email))))) {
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
 * Give a member what an accepted invitation grants: its local groups (a group deleted since is gone
 * from the list), and its name when the user has none yet. A group they are already in is skipped,
 * and not audited again. Each grant is audited as `audit` acting (the person, the SCIM connection
 * that provisioned them, or the admin applying a reviewed one), naming the invitation; `grantedBy`
 * is recorded as the grantor, the inviter unless an admin applied it. The one grant step of every
 * path, run in that path's transaction.
 */
export const applyInvitation = async (
  adapter: AuthAdapter,
  invitationId: string,
  {
    membershipId,
    userId,
    audit,
    grantedBy,
  }: { membershipId: string; userId: string; audit: InvitationEventActor; grantedBy?: string },
) => {
  const orgId = getCurrentOrganizationId()
  const row = await adapter.findOne<{ name: string | null; invitedBy: string | null }>({
    model: 'invitation',
    where: [{ field: 'id', value: invitationId }],
  })
  if (!row) {
    throw new Error(`Invitation ${invitationId} disappeared while being applied`)
  }
  const groups = await adapter.findMany<{ localGroupId: string }>({
    model: 'invitationLocalGroup',
    where: [{ field: 'invitationId', value: invitationId }],
  })
  for (const { localGroupId } of groups) {
    const alreadyIn = await adapter.findOne({
      model: 'localGroupMember',
      where: [
        { field: 'localGroupId', value: localGroupId },
        { field: 'membershipId', value: membershipId },
      ],
    })
    if (alreadyIn) {
      continue
    }

    await adapter.create({
      model: 'localGroupMember',
      data: { orgId, localGroupId, membershipId, addedBy: grantedBy ?? row.invitedBy },
    })
    await createAuditEvent(adapter, {
      action: 'local_group.member_added',
      outcome: 'success',
      ...audit,
      target: { type: 'local_group', id: localGroupId },
      metadata: { userId, invitationId },
    })
  }
  // Only into an empty name: an email-code sign-up starts with none, and the person can change it.
  if (row.name) {
    const renamed = await adapter.update({
      model: 'user',
      where: [
        { field: 'id', value: userId },
        { field: 'name', value: '' },
      ],
      update: { name: row.name },
    })
    if (renamed) {
      await createAuditEvent(adapter, {
        action: 'member.updated',
        outcome: 'success',
        ...audit,
        target: { type: 'user', id: userId },
        metadata: { fields: ['name'], invitationId, changes: { name: { from: '', to: row.name } } },
      })
    }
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
    .where(openInvitationWhere(email))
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
 * Invite one address to the current org and email it a single-use link. An address on a domain an
 * IdP connection claims is refused, and the refusal audited, unless `idpOverride` is set; using
 * the override is audited too. Inviting an address again revokes its pending invitation, because
 * a hashed token can't be resent. `locale` is the language of the email. `localGroupIds` and `name`
 * are what accepting it grants (see `applyInvitation`); each group must be the org's.
 */
export const createInvitation = async (
  database: typeof DbType,
  {
    email,
    invitedBy,
    idpOverride = false,
    locale,
    name,
    localGroupIds = [],
  }: {
    email: string
    invitedBy: string
    idpOverride?: boolean
    locale: AppLocale
    name?: string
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
  const created = await database.transaction(async (tx) => {
    for (const groupId of groupIds) {
      await findGroup(tx, groupId)
    }
    await revokePending(tx, recipient, invitedBy)
    const [row] = await tx
      .insert(invitation)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        email: recipient,
        tokenHash: hashInvitationToken(token),
        expiresAt: new Date(Date.now() + invitationTtlMs),
        // Recorded only when the domain is claimed, the one case the override changes anything.
        idpOverride: claimed,
        invitedBy,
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
      ...(groupIds.length > 0 && { metadata: { localGroupIds: groupIds } }),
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
 * member who joined stays as they are. One route serves both, so Dismiss is a revoke. It is one
 * status-guarded update, so it never wins over an Apply that got there first.
 */
export const revokeInvitation = async (
  database: typeof DbType,
  { invitationId, revokedBy }: { invitationId: string; revokedBy: string },
) =>
  database.transaction(async (tx) => {
    const [before] = await tx
      .select({ status: invitation.status })
      .from(invitation)
      .where(and(eq(invitation.orgId, getCurrentOrganizationId()), eq(invitation.id, invitationId)))
    const wasInReview = before?.status === 'in_review'
    const [row] = await tx
      .update(invitation)
      .set({ status: 'revoked', revokedAt: new Date(), revokedBy })
      .where(
        and(
          eq(invitation.orgId, getCurrentOrganizationId()),
          eq(invitation.id, invitationId),
          inArray(invitation.status, ['pending', 'in_review']),
        ),
      )
      .returning()
    if (!row) {
      throw new AdmissionError('INVITATION_NOT_FOUND')
    }
    await insertAuditEvent(tx, {
      action: 'invitation.revoked',
      outcome: 'success',
      actor: { type: 'user', id: revokedBy },
      target: { type: 'invitation', id: row.id },
      ...(wasInReview && { connectionId: row.joinedConnectionId, metadata: { reason: 'dismissed_review' } }),
    })
  })

/** An auth adapter outside any transaction, which can open one. */
type TransactionalAdapter = AuthAdapter & {
  transaction: <R>(callback: (tx: AuthAdapter) => Promise<R>) => Promise<R>
}

/**
 * Apply an invitation waiting in review to the member who joined: its groups (one deleted since is
 * gone) and its name when they have none, through the same `applyInvitation` as every other path.
 * The applying admin grants it, and every grant is audited as theirs. Works whatever `expires_at`
 * says; refused with `INVITATION_MEMBER_UNAVAILABLE` once that member is gone, blocked or without
 * access.
 */
export const applyReviewedInvitation = async (
  { adapter, database }: { adapter: TransactionalAdapter; database: QueryableDatabase },
  { invitationId, actorId }: { invitationId: string; actorId: string },
) => {
  const orgId = getCurrentOrganizationId()
  const inReview = [
    { field: 'orgId', value: orgId },
    { field: 'id', value: invitationId },
    { field: 'status', value: 'in_review' },
  ]
  const row = await adapter.findOne<
    InvitationRow & { joinedUserId: string | null; joinedVia: string | null; joinedConnectionId: string | null }
  >({
    model: 'invitation',
    where: inReview,
  })
  if (!row) {
    throw new AdmissionError('INVITATION_NOT_FOUND')
  }
  // Read before the transaction: a Drizzle read inside it would wait on it under PGlite.
  const joined = row.joinedUserId ? await getMemberAuthorization({ adapter, database }, row.joinedUserId) : null
  if (!row.joinedUserId || !joined?.access.allowed) {
    throw new AdmissionError('INVITATION_MEMBER_UNAVAILABLE')
  }
  const userId = row.joinedUserId
  await adapter.transaction(async (tx) => {
    const accepted = await tx.update({
      model: 'invitation',
      where: inReview,
      update: { status: 'accepted', acceptedByUserId: userId, acceptedAt: new Date() },
    })
    if (!accepted) {
      throw new AdmissionError('INVITATION_NOT_FOUND')
    }
    // A block that landed since the access check stops it too.
    const membership = await tx.findOne<{ id: string }>({
      model: 'orgMembership',
      where: [
        { field: 'orgId', value: orgId },
        { field: 'userId', value: userId },
        { field: 'blockedAt', value: null },
      ],
    })
    if (!membership) {
      throw new AdmissionError('INVITATION_MEMBER_UNAVAILABLE')
    }
    const audit = { actor: { type: 'user', id: actorId } } as const
    await applyInvitation(tx, invitationId, { membershipId: membership.id, userId, audit, grantedBy: actorId })
    await createAuditEvent(tx, {
      action: 'invitation.accepted',
      outcome: 'success',
      ...audit,
      target: { type: 'invitation', id: invitationId },
      connectionId: row.joinedConnectionId,
      metadata: { via: row.joinedVia, userId, reviewed: true },
    })
  })
}
