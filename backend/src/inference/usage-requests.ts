/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import { createAuthMacro } from '@/auth/elysia-plugin'
import { isCliGrantSession } from '@/dal/sessions'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import * as schema from '@/db/schema'
import { orgUsageRequest } from '@/db/schema'
import { adminErrorHandler } from '@/identity/admin/route-helpers'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { safeErrorHandler } from '@/middleware/error-handling'
import { loadMemberGroups, type MemberGroups } from '@/org/access'
import { sessionRejectedCode } from '@shared/session-rejected'
import type { UsageRequestStatus } from '@shared/usage-limits'
import { APIError } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { and, eq, isNull } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import {
  decideQuota,
  effectiveLimitCents,
  loadMemberUsageLimit,
  lockInferenceQuota,
  readInferenceSpend,
} from './usage-ledger'
import { notifyUsageRequest } from './usage-request-email'

/** Recheck the requester after waiting for the quota lock, using the transaction's connection. */
export const loadUsageRequester = async (tx: QueryableDatabase, auth: Auth, userId: string, membershipId: string) => {
  const [account] = await tx
    .select({ anonymous: schema.user.isAnonymous })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
  if (!account || account.anonymous) {
    return null
  }
  const adapter = drizzleAdapter(tx, { provider: 'pg', schema })(auth.options)
  const groups = await loadMemberGroups({ adapter, database: tx }, userId)
  return groups?.membershipId === membershipId ? groups : null
}

/** A request stays pending until an admin resolves it, even if the member falls below the limit. */
const requestEligibility = async (database: QueryableDatabase, groups: MemberGroups) => {
  const [pending] = await database
    .select({ id: orgUsageRequest.id })
    .from(orgUsageRequest)
    .where(
      and(
        eq(orgUsageRequest.orgId, getCurrentOrganizationId()),
        eq(orgUsageRequest.membershipId, groups.membershipId),
        isNull(orgUsageRequest.resolvedAt),
      ),
    )
  if (pending) {
    return 'pending'
  }
  const [spend, limit] = await Promise.all([
    readInferenceSpend(database, groups.userId, false, 'exclude-live'),
    loadMemberUsageLimit(database, groups),
  ])
  return decideQuota(spend, effectiveLimitCents(limit)).exceededWindow
}

/** Interactive members may ask for more even when the organization hides usage meters. */
export const createUsageRequestRoutes = (auth: Auth, database: typeof DbType, notify = notifyUsageRequest) =>
  new Elysia({ name: 'usage-request-routes' })
    .onError(adminErrorHandler)
    .onError(safeErrorHandler)
    .use(createAuthMacro(auth))
    .guard({ auth: true })
    .resolve(async ({ request, session, user, status }) => {
      if (request.headers.has('x-api-key')) {
        return status(403, { code: 'API_KEY_NOT_ALLOWED' })
      }
      if (isCliGrantSession(session.deviceId)) {
        return status(403, { code: 'INTERACTIVE_SESSION_REQUIRED' })
      }
      const { adapter } = await auth.$context
      const groups = user.isAnonymous ? null : await loadMemberGroups({ adapter, database }, user.id)
      if (!groups) {
        return status(403, { code: 'MEMBER_REQUIRED' })
      }
      return { groups }
    })
    .get('/org/usage-request', async ({ groups, set }): Promise<UsageRequestStatus> => {
      set.headers['cache-control'] = 'private, no-store'
      const window = await requestEligibility(database, groups)
      return { status: window === 'pending' ? 'pending' : window ? 'available' : 'unavailable' }
    })
    .post(
      '/org/usage-request',
      async ({ groups: initial, user, request, set, status }) => {
        const result = await database.transaction(async (tx) => {
          await lockInferenceQuota(tx, user.id)
          const groups = await loadUsageRequester(tx, auth, user.id, initial.membershipId)
          if (!groups) {
            throw new APIError('UNAUTHORIZED', { code: sessionRejectedCode })
          }
          const window = await requestEligibility(tx, groups)
          if (!window || window === 'pending') {
            return window
          }
          const [created] = await tx
            .insert(orgUsageRequest)
            .values({
              id: crypto.randomUUID(),
              orgId: getCurrentOrganizationId(),
              membershipId: groups.membershipId,
              window,
            })
            .onConflictDoNothing({
              target: [orgUsageRequest.orgId, orgUsageRequest.membershipId],
              where: isNull(orgUsageRequest.resolvedAt),
            })
            .returning()
          return created ? 'created' : 'pending'
        })
        if (!result) {
          return status(409, { code: 'USAGE_LIMIT_NOT_REACHED' })
        }
        if (result === 'created') {
          void notify(database, user.email, request.headers.get('X-App-Language'))
        }
        set.status = 204
      },
      { body: t.Undefined() },
    )
