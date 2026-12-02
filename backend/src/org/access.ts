/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { getSettings, isAgentAllowed } from '@/config/settings'
import {
  identityConnection,
  localGroupMember,
  orgAgent,
  orgProviderConnection,
  orgResourceGrant,
  scimGroup,
  scimGroupMember,
  scimUser,
} from '@/db/schema'
import { type AuthAdapter, computeAccess, loadAccessState } from '@/identity/access'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { OrgGrantableResourceType } from '@shared/org-agents'
import type { OrgResourceOrigin } from '@shared/org-resources'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'

/*
 * Which org resources a member may use. Computed on every call, with no cache, so a grant added or
 * removed applies on the member's next request. Models, skills, connections and MCP servers are
 * open to every member with access; agents need a group grant unless the deployment ships them.
 */

export type OrgResourceType = 'connection' | 'mcp_server' | 'model' | 'skill' | 'agent'

/** A member with access, and the groups whose grants reach them. */
export type MemberGroups = {
  userId: string
  membershipId: string
  localGroupIds: string[]
  scimGroups: { identityConnectionId: string; scimGroupId: string }[]
}

type AccessDeps = { adapter: AuthAdapter; database: QueryableDatabase }

/**
 * The member's groups, or null unless the user is a member with access now: an anonymous user, a
 * non-member, and a blocked, deprovisioned or removed member all get null. A SCIM group counts only
 * while its connection's SCIM side is active and the user's record on it is active, so a user
 * deactivated on one connection loses that connection's groups while another keeps them in.
 */
export const loadMemberGroups = async (
  { adapter, database }: AccessDeps,
  userId: string,
): Promise<MemberGroups | null> => {
  const state = await loadAccessState(adapter, userId)
  if (!state.membership || !computeAccess(state).allowed) {
    return null
  }
  const orgId = getCurrentOrganizationId()
  const membershipId = state.membership.id
  const [localGroups, scimGroups] = await Promise.all([
    database
      .select({ id: localGroupMember.localGroupId })
      .from(localGroupMember)
      .where(and(eq(localGroupMember.orgId, orgId), eq(localGroupMember.membershipId, membershipId))),
    database
      .select({ identityConnectionId: identityConnection.id, scimGroupId: scimGroup.id })
      .from(scimGroupMember)
      .innerJoin(
        scimUser,
        and(eq(scimUser.id, scimGroupMember.scimUserId), eq(scimUser.userId, userId), eq(scimUser.active, true)),
      )
      .innerJoin(scimGroup, and(eq(scimGroup.id, scimGroupMember.groupId), eq(scimGroup.provisioningDomainId, orgId)))
      .innerJoin(
        identityConnection,
        and(
          eq(identityConnection.orgId, orgId),
          eq(identityConnection.scimConnectionId, scimGroup.connectionId),
          eq(identityConnection.status, 'active'),
        ),
      ),
  ])
  return { userId, membershipId, localGroupIds: localGroups.map((group) => group.id), scimGroups }
}

/**
 * The conditions matching a grant that reaches the member through one of their groups, one per
 * group kind and SCIM group; empty when they are in none. Every read of "what is granted to this
 * member" builds on it, so they can't drift apart.
 */
export const memberGrantTargetsWhere = (groups: MemberGroups) => [
  ...(groups.localGroupIds.length > 0 ? [inArray(orgResourceGrant.localGroupId, groups.localGroupIds)] : []),
  ...groups.scimGroups.map((group) =>
    and(
      eq(orgResourceGrant.identityConnectionId, group.identityConnectionId),
      eq(orgResourceGrant.scimGroupId, group.scimGroupId),
    ),
  ),
]

/** Joins an agent's provider connection only while it is live and on; `connectionLive` reads the join. */
export const liveProviderConnectionJoin = () =>
  and(
    eq(orgProviderConnection.id, orgAgent.providerConnectionId),
    isNull(orgProviderConnection.deletedAt),
    eq(orgProviderConnection.enabled, true),
  )

/**
 * Whether members can use a live, enabled deployment agent: the provider connection it runs on, if
 * any, is live and on (`connectionLive`, from `liveProviderConnectionJoin`), and `ENABLED_AGENTS`
 * lets it through. The one rule for what members get and for every admin view of it.
 */
export const isUsableDeploymentAgent = (
  agent: { id: string; providerConnectionId: string | null },
  connectionLive: boolean,
) => (agent.providerConnectionId === null || connectionLive) && isAgentAllowed(getSettings(), agent.id)

/** The live (not deleted) agents of the current org that have `origin`. */
export const liveOrgAgentsWhere = (origin: OrgResourceOrigin) =>
  and(eq(orgAgent.orgId, getCurrentOrganizationId()), eq(orgAgent.origin, origin), isNull(orgAgent.deletedAt))

/** The ids of `type` the member holds a grant on, through any of their groups. */
export const grantedResourceIds = async (
  database: QueryableDatabase,
  groups: MemberGroups,
  type: OrgGrantableResourceType,
): Promise<string[]> => {
  const targets = memberGrantTargetsWhere(groups)
  if (targets.length === 0) {
    return []
  }
  const rows = await database
    .select({ id: orgResourceGrant.resourceId })
    .from(orgResourceGrant)
    .where(
      and(
        eq(orgResourceGrant.orgId, getCurrentOrganizationId()),
        eq(orgResourceGrant.resourceType, type),
        or(...targets),
      ),
    )
  // A member in two granted groups holds the same id twice.
  return [...new Set(rows.map((row) => row.id))]
}

/**
 * Whether the user may use the resource: any member with access for the open types and for an
 * agent the deployment ships, a member holding a grant for an admin's agent. A deleted agent is
 * usable by no one. For the open types the id isn't read: the caller checks that the resource is
 * the current org's, enabled and not deleted, and for agents that it is enabled.
 */
export const canUseOrgResource = async (
  deps: AccessDeps,
  userId: string,
  resource: { type: OrgResourceType; id: string },
): Promise<boolean> => {
  const groups = await loadMemberGroups(deps, userId)
  if (!groups) {
    return false
  }
  if (resource.type !== 'agent') {
    return true
  }
  const [agent] = await deps.database
    .select({ origin: orgAgent.origin })
    .from(orgAgent)
    .where(
      and(eq(orgAgent.id, resource.id), eq(orgAgent.orgId, getCurrentOrganizationId()), isNull(orgAgent.deletedAt)),
    )
  if (!agent) {
    return false
  }
  if (agent.origin === 'deployment') {
    return true
  }
  return (await grantedResourceIds(deps.database, groups, 'agent')).includes(resource.id)
}
