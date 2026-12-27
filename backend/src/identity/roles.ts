/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { memberRoleGrant } from '@/db/schema'
import { adminRole } from '@shared/admin-api'
import { and, eq } from 'drizzle-orm'
import { type AccessDecision, type AuthAdapter, computeAccess, loadAccessState } from './access'
import { getCurrentOrganizationId } from './current-organization'

/** Every member with access holds this role. */
export const memberRole = 'member'

export { adminRole }

/** The roles an admin can grant: the ones the system knows. `member` is implicit. */
export const assignableRoles = [adminRole] as const

/**
 * A membership's roles: `member`, plus its `member_role_grant` rows, the bootstrap admin's
 * included. Groups, local or SCIM, grant no role. Through Drizzle, not the auth adapter: roles are
 * never needed inside a hook.
 */
const loadRoles = async (database: QueryableDatabase, membership: { id: string }): Promise<Set<string>> => {
  const grants = await database
    .select({ role: memberRoleGrant.role })
    .from(memberRoleGrant)
    .where(and(eq(memberRoleGrant.orgId, getCurrentOrganizationId()), eq(memberRoleGrant.membershipId, membership.id)))
  return new Set([memberRole, ...grants.map((grant) => grant.role)])
}

export type MemberAuthorization = { access: AccessDecision; roles: Set<string> }

/**
 * A user's access and roles in the current org. Roles are usable only with access, so a refused
 * member has none, even when a local grant (the bootstrap admin's, say) is still stored.
 */
export const getMemberAuthorization = async (
  { adapter, database }: { adapter: AuthAdapter; database: QueryableDatabase },
  userId: string,
): Promise<MemberAuthorization> => {
  const state = await loadAccessState(adapter, userId)
  const access = computeAccess(state)
  if (!access.allowed || !state.membership) {
    return { access, roles: new Set() }
  }
  return { access, roles: await loadRoles(database, state.membership) }
}
