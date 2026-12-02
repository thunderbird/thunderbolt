/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import type { Availability } from '../../components/guarded-action'
import {
  adminRole,
  type AdminMember,
  type ConnectionStatus,
  type Invitation,
  type InvitationRole,
  type MemberRoleSource,
} from '@shared/admin-api'

type MemberSource = AdminMember['sources'][number]

export type ConnectionStatusById = ReadonlyMap<string, ConnectionStatus>

const available: Availability = { available: true }

/** An action that can't run, with the reason to show. */
const unavailable = (reason: MessageDescriptor): Availability => ({ available: false, reason })

/** Whether the member holds the admin role from any source. */
export const isAdmin = (member: AdminMember) => member.roles.some((source) => source.role === adminRole)

/**
 * Whether the member can still sign in when every identity provider is down: they have access and no
 * IdP requires SSO of them, so a SCIM-only connection leaves email-code sign-in open. The same rule
 * the backend's count of such admins uses.
 */
export const canSignInWithoutIdp = (member: AdminMember) => member.access.allowed && !member.requiresSso

/** Whether a role source is a direct grant (local or bootstrap) rather than a group's. */
const isAdminGrant = (source: MemberRoleSource) => source.from === 'local' || source.from === 'bootstrap'

/** The member's own grant of admin, local or bootstrap: the only kind a revoke removes. */
export const hasAdminGrant = (member: AdminMember) =>
  member.roles.some((source) => source.role === adminRole && isAdminGrant(source))

/** Whether every admin source the member has matches `isSource`, so losing those takes admin away. */
const holdsAdminOnlyThrough = (member: AdminMember, isSource: (source: MemberRoleSource) => boolean) => {
  const adminSources = member.roles.filter((source) => source.role === adminRole)
  return adminSources.length > 0 && adminSources.every(isSource)
}

/**
 * Whether removing the signed-in admin from a local group takes admin away from them: the group
 * maps to admin, and nothing else makes them one.
 */
export const isSelfDemotingGroupRemoval = (self: AdminMember, groupId: string) =>
  holdsAdminOnlyThrough(self, (source) => source.from === 'local_group' && source.groupId === groupId)

/** The name of the connection a SCIM role source came through, or its id when the member has no link to it. */
export const roleSourceConnectionName = (member: AdminMember, source: MemberRoleSource) =>
  member.sources.find((item) => item.connection?.id === source.connectionId)?.connection?.name ?? source.connectionId

/** Where admin comes from besides a direct grant: a local group, or a SCIM group of a connection. */
export type GroupAdminSource =
  | { from: 'local_group'; groupId: string; groupName: string }
  | { from: 'scim'; groupId: string; groupName: string; connectionId: string; connectionName: string }

/** A local group with the roles it maps to, as Groups lists it. */
type GroupWithRoles = { id: string; name: string; roles: string[] }

type ScimAdminSource = MemberRoleSource & { from: 'scim'; groupId: string; connectionId: string }

const isScimAdminSource = (source: MemberRoleSource): source is ScimAdminSource =>
  source.role === adminRole &&
  source.from === 'scim' &&
  source.groupId !== undefined &&
  source.connectionId !== undefined

/**
 * The local groups among `groupIds` that map to admin. A group `member` is in now reads from the
 * member's own roles, the fresher answer; any other from `groups`, which adds nothing until it loads.
 */
const getLocalGroupAdminSources = (
  groupIds: string[],
  groups: GroupWithRoles[] | undefined,
  member?: AdminMember,
): GroupAdminSource[] =>
  groupIds.flatMap((groupId) => {
    const group = groups?.find((item) => item.id === groupId)
    if (member?.groups.some((own) => own.id === groupId)) {
      const own = member.roles.find(
        (source) => source.role === adminRole && source.from === 'local_group' && source.groupId === groupId,
      )
      return own ? [{ from: 'local_group' as const, groupId, groupName: own.groupName ?? group?.name ?? groupId }] : []
    }
    return group?.roles.includes(adminRole) ? [{ from: 'local_group' as const, groupId, groupName: group.name }] : []
  })

/**
 * The groups that would make the member admin with the edit's `groupIds`: each local group in it
 * that maps to admin, and their SCIM groups mapped to admin. `groups` is the org's groups with
 * their roles.
 */
export const getGroupAdminSources = (
  member: AdminMember,
  groupIds: string[],
  groups: GroupWithRoles[] | undefined,
): GroupAdminSource[] => [
  ...getLocalGroupAdminSources(groupIds, groups, member),
  ...member.roles.filter(isScimAdminSource).map((source) => ({
    from: 'scim' as const,
    groupId: source.groupId,
    groupName: source.groupName ?? source.groupId,
    connectionId: source.connectionId,
    // Typed optional, so the id stands in; `isScimAdminSource` makes sure there is one.
    connectionName: roleSourceConnectionName(member, source) ?? source.connectionId,
  })),
]

export type RolePickerState = {
  value: InvitationRole
  /** Admin that only a group gives: the picker shows it but can't take it away. */
  isLocked: boolean
  groupSources: GroupAdminSource[]
  /** The direct grant is the bootstrap admin's, and the draft keeps it. */
  hasBootstrapGrant: boolean
}

/**
 * The Role picker. It changes only the direct admin grant (`isAdmin`). Admin that only a group
 * gives shows as Admin, locked, until the draft leaves that group. With both, picking Member
 * removes just the grant (`hasSavedGrant`); the group keeps them admin.
 */
const rolePickerState = ({
  groupSources,
  hasSavedGrant,
  isAdmin: draftIsAdmin,
  hasBootstrapGrant,
}: {
  groupSources: GroupAdminSource[]
  hasSavedGrant: boolean
  isAdmin: boolean
  hasBootstrapGrant: boolean
}): RolePickerState => {
  const isLocked = groupSources.length > 0 && !hasSavedGrant && !draftIsAdmin
  return { value: isLocked || draftIsAdmin ? adminRole : 'member', isLocked, groupSources, hasBootstrapGrant }
}

/** The edit form's Role picker, for `member` with the draft's direct grant and groups. */
export const getRolePickerState = (
  member: AdminMember,
  draft: { isAdmin: boolean; groupIds: string[] },
  groups: GroupWithRoles[] | undefined,
): RolePickerState =>
  rolePickerState({
    groupSources: getGroupAdminSources(member, draft.groupIds, groups),
    hasSavedGrant: hasAdminGrant(member),
    isAdmin: draft.isAdmin,
    hasBootstrapGrant:
      draft.isAdmin && member.roles.some((source) => source.role === adminRole && source.from === 'bootstrap'),
  })

/** The invite form's Role picker: the chosen role, locked on Admin while a chosen group maps to it. */
export const getInviteRolePickerState = (
  draft: { role: InvitationRole; groupIds: string[] },
  groups: GroupWithRoles[] | undefined,
): RolePickerState =>
  rolePickerState({
    groupSources: getLocalGroupAdminSources(draft.groupIds, groups),
    hasSavedGrant: false,
    isAdmin: draft.role === adminRole,
    hasBootstrapGrant: false,
  })

/**
 * Whether a save takes admin away from the signed-in admin editing themselves: they are admin now,
 * and the draft keeps neither a direct grant nor a group that makes them one, as the picker reads it.
 */
export const isSelfDemotingEdit = (
  member: AdminMember,
  selfId: string | null,
  draft: { isAdmin: boolean; groupIds: string[] },
  groups: GroupWithRoles[] | undefined,
) =>
  member.userId === selfId &&
  isAdmin(member) &&
  !draft.isAdmin &&
  getGroupAdminSources(member, draft.groupIds, groups).length === 0

/** Whether an invitation makes the person admin: its role, or a group it carries that maps to admin. */
export const invitationGrantsAdmin = (invitation: Invitation) =>
  invitation.role === adminRole || invitation.groups.some((group) => group.roles.includes(adminRole))

/** Whether an IdP mirrors the member's name, so it would overwrite an edit. */
export const isNameIdpManaged = (member: AdminMember) => member.idpManaged?.fields.includes('name') ?? false

/** Whether the member can be blocked: anyone but yourself. */
export const getBlockState = (member: AdminMember, selfId: string | null): Availability =>
  member.userId === selfId ? unavailable(msg`You can't block yourself.`) : available

export type RevokeAdminState =
  | { available: true; confirmSelfDemotion: boolean }
  | { available: false; reason: MessageDescriptor }

/**
 * Revoking removes the member's own grant. Admin held only through a group stays until the group
 * changes, so there's nothing to revoke. Revoking your own last admin source needs a confirm,
 * because it takes the admin screens away from you.
 */
export const getRevokeAdminState = (member: AdminMember, selfId: string | null): RevokeAdminState => {
  if (!hasAdminGrant(member)) {
    return { available: false, reason: msg`Admin comes from a group. Change the group to take it away.` }
  }
  return {
    available: true,
    confirmSelfDemotion: member.userId === selfId && holdsAdminOnlyThrough(member, isAdminGrant),
  }
}

/**
 * Detach is offered on a member's SCIM link only. The IdP must have deleted the user, or the
 * connection's SCIM side must be retiring or retired; an unknown connection status counts as active.
 */
export const getDetachState = (
  source: MemberSource,
  member: AdminMember,
  selfId: string | null,
  connectionStatusById: ConnectionStatusById,
): Availability | null => {
  if (source.kind !== 'scim' || !source.connection) {
    return null
  }
  if (member.userId === selfId) {
    return unavailable(msg`You can't detach your own link.`)
  }
  const connectionActive = (connectionStatusById.get(source.connection.id) ?? 'active') === 'active'
  if (source.status === 'removed' || !connectionActive) {
    return available
  }
  return source.status === 'suspended'
    ? unavailable(msg`The identity provider only suspended them. Delete the user there first.`)
    : unavailable(msg`The identity provider still vouches for them. Remove them there first.`)
}

/**
 * Permanent deletion, for a member who has lost access. Null while they have access: the action
 * isn't offered at all. An IdP that only suspended them can still reactivate them.
 */
export const getPurgeState = (member: AdminMember, connectionStatusById: ConnectionStatusById): Availability | null => {
  if (member.access.allowed) {
    return null
  }
  const suspendedByIdp = member.sources.some(
    (source) =>
      source.kind === 'scim' &&
      source.status === 'suspended' &&
      source.connection !== null &&
      (connectionStatusById.get(source.connection.id) ?? 'active') === 'active',
  )
  return suspendedByIdp
    ? unavailable(msg`The identity provider can reactivate them. Delete the user there first.`)
    : available
}
