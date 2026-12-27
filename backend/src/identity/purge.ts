/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import { user } from '@/db/schema'
import type { AdminErrorCode } from '@shared/admin-api'
import { APIError } from 'better-auth'
import { eq } from 'drizzle-orm'
import { computeAccess, idpManagingSources } from './access'
import { assertNotLastAdmin, lockAdminSet } from './admin/members'
import { insertAuditEvent } from './audit/write'
import { lockAccessState } from './lock-access-state'

const refuse = (message: string, code: AdminErrorCode) => new APIError('CONFLICT', { message, code })

const memberNotFound = () => new APIError('NOT_FOUND', { message: 'Member not found', code: 'MEMBER_NOT_FOUND' })

/**
 * Permanently delete a member, and everything they own: the user row cascades to their data,
 * devices, `org_envelopes`, sessions and SCIM records, the tombstone included. Server-only, for the
 * admin routes. Refused for the admin themselves, the last admin, a member an active SCIM connection
 * still vouches for, blocked or not (the IdP would recreate them), and one an IdP has only suspended, since
 * `active:false` can be reversed. The audit event has no foreign key, so it outlives the user.
 *
 * The admin set is locked first, as in `blockMember`, then the user, their membership and its
 * sources (`lockAccessState`).
 */
export const purgeMember = async (
  database: typeof DbType,
  { userId, actorId }: { userId: string; actorId: string },
) => {
  if (userId === actorId) {
    throw new APIError('BAD_REQUEST', { message: 'Admins cannot purge themselves', code: 'PURGE_SELF' })
  }
  await database.transaction(async (tx) => {
    await lockAdminSet(tx)
    await assertNotLastAdmin(tx, userId)
    const locked = await lockAccessState(tx, userId)
    if (!locked || locked.isAnonymous) {
      throw memberNotFound()
    }
    const { state } = locked
    const access = computeAccess(state)
    if (idpManagingSources(state).some((source) => source.status === 'active')) {
      throw refuse('An identity provider still manages this member', 'MEMBER_IDP_MANAGED')
    }
    if (idpManagingSources(state).some((source) => source.status === 'suspended')) {
      throw refuse('An identity provider has only suspended this member', 'MEMBER_SUSPENDED_BY_IDP')
    }
    await insertAuditEvent(tx, {
      action: 'member.purged',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'user', id: userId },
      metadata: access.allowed ? { hadAccess: true } : { reason: access.reason },
    })
    await tx.delete(user).where(eq(user.id, userId))
  })
}
