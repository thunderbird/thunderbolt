/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgMembership, orgUsageRequest, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import { beforeUtcTimestampCursor, exactUtcTimestamp, pageQuery, toPage } from '@/identity/admin/pagination'
import { passRequiredBody, timestampCursor } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { orgInvalidRequest } from '@/org/resource-secrets'
import { adminPageSize, type PageQuery, type ResolveUsageRequestBody } from '@shared/admin-api'
import { centsToNanoUsd, usageLimitMaxCents } from '@shared/usage-limits'
import { APIError } from 'better-auth'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { t } from 'elysia'
import { applyUsageLimit, usageId } from './admin-usage-limits'
import { quotaCents, resetMemberQuota } from './admin-usage-quotas'
import { effectiveLimitCents, loadMemberUsageLimit, lockInferenceQuota, readInferenceSpend } from './usage-ledger'
import { loadUsageRequester } from './usage-requests'

export const resolveUsageRequestBody = t.Union([
  t.Object({ action: t.Literal('raise'), limitCents: quotaCents }, { additionalProperties: t.Never() }),
  t.Object({ action: t.Literal('reset') }, { additionalProperties: t.Never() }),
  t.Object({ action: t.Literal('dismiss') }, { additionalProperties: t.Never() }),
])

const requestingMember = and(
  eq(orgMembership.id, orgUsageRequest.membershipId),
  eq(orgMembership.orgId, orgUsageRequest.orgId),
)

/** Newest open requests first, preserving microseconds at page boundaries. */
export const listUsageRequests = async (database: QueryableDatabase, { cursor, limit = adminPageSize }: PageQuery) => {
  const after = timestampCursor(cursor)
  const { id, createdAt, window, orgId, resolvedAt } = orgUsageRequest
  const rows = await database
    .select({
      id,
      member: { id: user.id, name: user.name, email: user.email },
      window,
      createdAt,
      cursorAt: exactUtcTimestamp(createdAt),
    })
    .from(orgUsageRequest)
    .innerJoin(orgMembership, requestingMember)
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(
      and(
        eq(orgId, getCurrentOrganizationId()),
        isNull(resolvedAt),
        after ? beforeUtcTimestampCursor(createdAt, id, after) : undefined,
      ),
    )
    .orderBy(desc(createdAt), desc(id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.cursorAt, row.id])
  return {
    items: page.items.map(({ id, member, window, createdAt }) => ({ id, member, window, createdAt })),
    nextCursor: page.nextCursor,
  }
}

const limitChanged = () => new APIError('CONFLICT', { code: 'USAGE_LIMIT_CHANGED' })

/** A pending request can outlive the member's access. */
const requireRequester = async (tx: QueryableDatabase, auth: Auth, userId: string, membershipId: string) => {
  const groups = await loadUsageRequester(tx, auth, userId, membershipId)
  if (!groups) {
    throw limitChanged()
  }
  return groups
}

/** Check the current effective limit and counted spend under the same lock as a direct monthly edit. */
const validateRaise = async (
  tx: QueryableDatabase,
  auth: Auth,
  userId: string,
  membershipId: string,
  limitCents: number,
) => {
  const groups = await requireRequester(tx, auth, userId, membershipId)
  const current = effectiveLimitCents(await loadMemberUsageLimit(tx, groups))
  const { monthSpentNanoUsd } = await readInferenceSpend(tx, userId, false)
  if (
    current === null ||
    monthSpentNanoUsd < centsToNanoUsd(current) ||
    centsToNanoUsd(limitCents) <= monthSpentNanoUsd
  ) {
    throw limitChanged()
  }
  return current
}

/** Lock the request so only one admin can resolve it. Commit any quota change and audit events with the decision. */
const resolveUsageRequest = (
  database: typeof DbType,
  auth: Auth,
  requestId: string,
  body: ResolveUsageRequestBody,
  actorId: string,
) =>
  database.transaction(async (tx) => {
    const scopedRequest = and(eq(orgUsageRequest.orgId, getCurrentOrganizationId()), eq(orgUsageRequest.id, requestId))
    const [request] = await tx
      .select({
        window: orgUsageRequest.window,
        resolvedAt: orgUsageRequest.resolvedAt,
        membershipId: orgMembership.id,
        userId: orgMembership.userId,
      })
      .from(orgUsageRequest)
      .innerJoin(orgMembership, requestingMember)
      .where(scopedRequest)
      .for('update', { of: orgUsageRequest })
    if (!request) {
      throw new APIError('NOT_FOUND', { code: 'USAGE_REQUEST_NOT_FOUND' })
    }
    if (request.resolvedAt) {
      throw new APIError('CONFLICT', { code: 'USAGE_REQUEST_RESOLVED' })
    }
    const { window, userId, membershipId } = request
    if (
      (body.action === 'raise' && (window !== 'month' || body.limitCents > usageLimitMaxCents)) ||
      (body.action === 'reset' && window === 'month')
    ) {
      throw orgInvalidRequest()
    }
    if (body.action !== 'dismiss') {
      await lockInferenceQuota(tx, userId)
    }
    if (body.action === 'reset') {
      await requireRequester(tx, auth, userId, membershipId)
      await resetMemberQuota(tx, membershipId, userId, window, actorId)
    }
    const from =
      body.action === 'raise'
        ? await applyUsageLimit(
            tx,
            { target: { kind: 'member', userId }, monthlyLimitCents: body.limitCents, actorId },
            () => validateRaise(tx, auth, userId, membershipId, body.limitCents),
          )
        : undefined
    await tx
      .update(orgUsageRequest)
      .set({
        resolution: body.action,
        resolvedAt: sql`statement_timestamp()`,
        resolvedBy: actorId,
        raisedToCents: body.action === 'raise' ? body.limitCents : null,
      })
      .where(scopedRequest)
    await insertAuditEvent(tx, {
      action: 'usage_request.resolved',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'user', id: userId },
      metadata: { usageRequestId: requestId, window, action: body.action },
      changes: body.action === 'raise' ? { limitCents: { from, to: body.limitCents } } : null,
    })
  })

/** List open requests and let an interactive admin resolve one. */
export const createUsageRequestAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-request-admin-routes', auth, database)
    .get(
      '/admin/usage-requests',
      ({ query, set }) => {
        set.headers['cache-control'] = 'private, no-store'
        return listUsageRequests(database, query)
      },
      { query: t.Object(pageQuery) },
    )
    .post(
      '/admin/usage-requests/:requestId/resolve',
      async ({ credential, status, params, body, user, set }) => {
        if (credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        await resolveUsageRequest(database, auth, params.requestId, body, user.id)
        set.status = 204
      },
      { params: t.Object({ requestId: usageId }), body: resolveUsageRequestBody },
    )
