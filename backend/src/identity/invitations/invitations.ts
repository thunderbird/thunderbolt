/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { groupRoleMapping, invitation, invitationLocalGroup, localGroup, orgMembership, user } from '@/db/schema'
import { normalizeEmail } from '@/lib/email'
import type { AppLocale } from '@shared/i18n/locales'
import { and, eq, inArray } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { AuthAdapter } from '../access'
import { AdmissionError } from '../admission-error'
import { createAuditEvent, insertAuditEvent, recordFailedAttempt } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'
import { groupNotFound } from '../admin/groups'
import { findOrgDomainForEmail, getOrgDomainForEmail, isClaimedDomain } from '../domains'
import { adminRole, type AssignableRole, assignableRoles, getMemberAuthorization } from '../roles'
import { sendInvitationEmail as defaultSendInvitationEmail } from './email'

/** How long an invitation stays usable. The email says "one week", so change both together. */
export const invitationTtlMs = 7 * 24 * 60 * 60 * 1000

/** The most local groups one invitation can carry: the route's limit, and what acceptance reads. */
export const maxInvitationGroups = 100

/** What admission reads from an `invitation` row. */
export type InvitationRow = {
  id: string
  email: string
  status: 'pending' | 'accepted' | 'revoked'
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

/** Whether `userId` (null once the inviter's account is deleted) is an admin with access now. */
const holdsAdmin = async (adapter: AuthAdapter, database: QueryableDatabase, userId: string | null) =>
  userId !== null && (await getMemberAuthorization({ adapter, database }, userId)).roles.has(adminRole)

/**
 * Accept the usable invitation for a signing-in user's address, inside the sign-in transaction.
 * The status-guarded update makes it single use: when no pending row matches any more, the
 * invitation was consumed elsewhere and this returns null. Otherwise it returns what accepting
 * grants. Admin, whether as the role or through a group that maps to it, is granted only while
 * the inviter still holds admin with access; otherwise it is dropped and `invitation.accepted`
 * says so. `database` reads the inviter's roles, as the admin guard does.
 */
export const consumeInvitation = async (
  adapter: AuthAdapter,
  database: QueryableDatabase,
  { id: userId, email }: { id: string; email: string },
): Promise<AcceptedInvitation | null> => {
  const orgId = getCurrentOrganizationId()
  const recipient = normalizeEmail(email)
  const row = await adapter.findOne<InvitationRow>({
    model: 'invitation',
    where: [
      { field: 'orgId', value: orgId },
      { field: 'email', value: recipient },
      { field: 'status', value: 'pending' },
    ],
  })
  if (!row || !isUsableInvitation(row, isClaimedDomain(await findOrgDomainForEmail(adapter, recipient)))) {
    return null
  }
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
  const skipsAdmin = grantsAdmin && !(await holdsAdmin(adapter, database, row.invitedBy))
  await createAuditEvent(adapter, {
    action: 'invitation.accepted',
    outcome: 'success',
    actor: { type: 'user', id: userId },
    target: { type: 'invitation', id: row.id },
    ...(skipsAdmin && {
      metadata: {
        invitedBy: row.invitedBy,
        roleSkipped: 'inviter_not_admin',
        skippedLocalGroupIds: adminGroupIds,
      },
    }),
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
 * Give a member an accepted invitation admitted what it grants: its role, its local groups (a
 * group deleted since is gone from the list), and its name when the user has none yet. Each grant
 * is audited as the member's own, naming the invitation and the inviter. Runs in the sign-in
 * transaction, right after the membership is created.
 */
export const applyInvitation = async (
  adapter: AuthAdapter,
  { id: invitationId, name, invitedBy, role, localGroupIds }: AcceptedInvitation,
  { membershipId, userId }: { membershipId: string; userId: string },
) => {
  const orgId = getCurrentOrganizationId()
  const actor = { type: 'user', id: userId } as const
  if (role) {
    await adapter.create({
      model: 'memberRoleGrant',
      data: { orgId, membershipId, role, source: 'local', grantedBy: invitedBy },
    })
    await createAuditEvent(adapter, {
      action: 'member.role_granted',
      outcome: 'success',
      actor,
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
      actor,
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

/** Revoke a pending invitation. */
export const revokeInvitation = async (
  database: typeof DbType,
  { invitationId, revokedBy }: { invitationId: string; revokedBy: string },
) =>
  database.transaction(async (tx) => {
    const [row] = await tx
      .select({ email: invitation.email })
      .from(invitation)
      .where(
        and(
          eq(invitation.orgId, getCurrentOrganizationId()),
          eq(invitation.id, invitationId),
          eq(invitation.status, 'pending'),
        ),
      )
    if (!row) {
      throw new AdmissionError('INVITATION_NOT_FOUND')
    }
    await revokePending(tx, row.email, revokedBy)
  })
