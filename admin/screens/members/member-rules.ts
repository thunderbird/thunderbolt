/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import type { Availability } from '../../components/guarded-action'
import { adminRole, type AdminMember, type ConnectionStatus } from '@shared/admin-api'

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

/** Whether an IdP mirrors the member's name, so it would overwrite an edit. */
export const isNameIdpManaged = (member: AdminMember) => member.idpManaged?.fields.includes('name') ?? false

/** Whether an IdP mirrors the member's email, so it would overwrite an edit. */
export const isEmailIdpManaged = (member: AdminMember) => member.idpManaged?.fields.includes('email') ?? false

/** Whether the member can be blocked: anyone but yourself. */
export const getBlockState = (member: AdminMember, selfId: string | null): Availability =>
  member.userId === selfId ? unavailable(msg`You can't block yourself.`) : available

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
 * Permanent deletion: offered for anyone but yourself. Disabled while an identity provider could
 * bring them back: it still vouches for them, or only suspended them and can reactivate them.
 */
export const getPurgeState = (
  member: AdminMember,
  selfId: string | null,
  connectionStatusById: ConnectionStatusById,
): Availability | null => {
  if (member.userId === selfId) {
    return null
  }
  const scimSourceIs = (status: MemberSource['status']) =>
    member.sources.some(
      (source) =>
        source.kind === 'scim' &&
        source.status === status &&
        source.connection !== null &&
        (connectionStatusById.get(source.connection.id) ?? 'active') === 'active',
    )
  const stillVouches = unavailable(msg`The identity provider still vouches for them. Remove them there first.`)
  if (scimSourceIs('active')) {
    return stillVouches
  }
  if (member.access.allowed) {
    return member.idpManaged ? stillVouches : available
  }
  return scimSourceIs('suspended')
    ? unavailable(msg`The identity provider can reactivate them. Delete the user there first.`)
    : available
}
