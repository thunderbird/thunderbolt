/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getBootstrapAdminEmails, getSettings } from '@/config/settings'
import { normalizeEmail } from '@/lib/email'
import type { AuthAdapter, MembershipRow } from './access'
import { createAuditEvent } from './audit/write'
import { getCurrentOrganizationId } from './current-organization'
import { settleInvitationAtSignIn } from './invitations/invitations'
import { addMembershipSource, createMembership } from './membership'
import { adminRole } from './roles'
import { otpSignInPath, type SignIn, ssoSignInPaths } from './sign-in'

/** Whether `BOOTSTRAP_ADMIN_EMAILS` lists this address. */
export const isBootstrapAdminEmail = (email: string) =>
  getBootstrapAdminEmails(getSettings()).includes(normalizeEmail(email))

/**
 * An email-code sign-in proves the address, and so does an SSO sign-in unless the provider says the
 * address is unverified. Any other sign-in counts once the address was verified.
 */
const isVerifiedSignIn = ({ user, path, idpDeniedEmailVerified }: SignIn) =>
  path === otpSignInPath ||
  (path !== undefined && ssoSignInPaths.includes(path) && !idpDeniedEmailVerified) ||
  user.emailVerified

/**
 * Grant the admin role, once per address, to a listed email at its first verified sign-in, by any
 * method. The `bootstrap_admin_grant` row is the marker: once it exists the address is never
 * granted again, so removing the role, deleting the account, or removing the email and restarting
 * all stick. The row has no foreign key to the user, so it outlives the account. A listed address
 * with no membership is still admitted, as a plain member. Returns the membership.
 */
export const applyBootstrapAdmin = async (
  adapter: AuthAdapter,
  signIn: SignIn,
  membership: MembershipRow | null,
): Promise<MembershipRow | null> => {
  const email = normalizeEmail(signIn.user.email)
  if (!isBootstrapAdminEmail(email) || !isVerifiedSignIn(signIn)) {
    return membership
  }
  const orgId = getCurrentOrganizationId()
  const admission = { kind: 'bootstrap', ref: email } as const
  const applied = await adapter.findOne({
    model: 'bootstrapAdminGrant',
    where: [
      { field: 'orgId', value: orgId },
      { field: 'email', value: email },
    ],
  })
  if (applied) {
    if (membership) {
      return membership
    }
    const created = await createMembership(adapter, signIn.user.id, admission)
    await settleInvitationAtSignIn(adapter, signIn, created.id, 'bootstrap')
    return created
  }

  await adapter.create({ model: 'bootstrapAdminGrant', data: { orgId, email } })
  const target = membership ?? (await createMembership(adapter, signIn.user.id, admission))
  if (membership) {
    await addMembershipSource(adapter, membership.id, admission)
  }
  const existingGrant = await adapter.findOne({
    model: 'memberRoleGrant',
    where: [
      { field: 'membershipId', value: target.id },
      { field: 'role', value: adminRole },
    ],
  })
  if (!existingGrant) {
    await adapter.create({
      model: 'memberRoleGrant',
      data: { orgId, membershipId: target.id, role: adminRole, source: 'bootstrap' },
    })
  }
  await createAuditEvent(adapter, {
    action: 'member.bootstrap_admin_granted',
    outcome: 'success',
    actor: { type: 'system' },
    target: { type: 'user', id: signIn.user.id },
  })
  // A membership only this grant created skipped the admission rules, and so their invitation.
  if (!membership) {
    await settleInvitationAtSignIn(adapter, signIn, target.id, 'bootstrap')
  }
  return target
}
