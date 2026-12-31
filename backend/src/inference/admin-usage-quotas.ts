/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import type * as schema from '@/db/schema'
import { orgMemberQuota, orgUsageQuota, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import { findMembershipId } from '@/identity/admin/groups'
import { passRequiredBody } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { ResetUsageQuotaBody, UsageQuotaSettings } from '@shared/admin-api'
import { usageWindows } from '@shared/usage-limits'
import { APIError } from 'better-auth'
import { eq, sql } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { t } from 'elysia'
import { usageId } from './admin-usage-limits'
import { getUsageQuotaSettings } from './usage-quotas'
import { lockInferenceQuota } from './usage-ledger'

// t.Integer accepts numeric strings and additionalProperties: false drops extra fields. Reject both here.
export const quotaCents = t.Number({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 })
const rollingLimit = t.Union([quotaCents, t.Null()])
const quotaFields = {
  anonymousFiveHourCents: rollingLimit,
  anonymousSevenDayCents: rollingLimit,
  registeredFiveHourCents: rollingLimit,
  registeredSevenDayCents: rollingLimit,
}

export const usageQuotaPatchBody = t.Partial(t.Object(quotaFields), {
  additionalProperties: t.Never(),
  minProperties: 1,
})
export const resetUsageQuotaBody = t.Object(
  {
    target: t.Union([
      t.Object({ kind: t.Literal('member'), userId: usageId }, { additionalProperties: t.Never() }),
      t.Object({ kind: t.Literal('organization') }, { additionalProperties: t.Never() }),
    ]),
    window: t.Union([...usageWindows.map((window) => t.Literal(window)), t.Literal('all')]),
  },
  { additionalProperties: t.Never() },
)

const unavailable = () => new APIError('SERVICE_UNAVAILABLE', { code: 'USAGE_QUOTA_UNAVAILABLE' })

/** Only public boot may initialize the quota row. */
export const requireUsageQuotaSettings = async (database: QueryableDatabase) => {
  const settings = await getUsageQuotaSettings(database)
  if (!settings) {
    throw unavailable()
  }
  return settings
}

/** Lock the org row so each edit sees and audits the previous edit's values. */
const updateUsageQuotas = (database: typeof DbType, patch: Partial<UsageQuotaSettings>, actorId: string) =>
  database.transaction(async (tx) => {
    const orgId = getCurrentOrganizationId()
    const [current] = await tx.select().from(orgUsageQuota).where(eq(orgUsageQuota.orgId, orgId)).for('update')
    if (!current) {
      throw unavailable()
    }
    const settings: Partial<UsageQuotaSettings> = {}
    const changes: Record<string, { from: number | null; to: number | null }> = {}
    for (const field of Object.keys(quotaFields) as (keyof UsageQuotaSettings)[]) {
      const to = patch[field]
      if (to !== undefined && to !== current[field]) {
        settings[field] = to
        changes[field] = { from: current[field], to }
      }
    }
    if (Object.keys(changes).length > 0) {
      await tx.update(orgUsageQuota).set(settings).where(eq(orgUsageQuota.orgId, orgId))
      await insertAuditEvent(tx, {
        action: 'usage_quota.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'organization', id: orgId },
        changes,
      })
    }
    return requireUsageQuotaSettings(tx)
  })

type ResetWindow = ResetUsageQuotaBody['window']
type QuotaWriter = Pick<PgDatabase<PgQueryResultHKT, typeof schema>, 'insert' | 'update'>
const floorColumn = { '5h': 'fiveHourFrom', '7d': 'sevenDayFrom', month: 'monthFrom', all: 'fiveHourFrom' } as const

/** Keep the later reset time even when statements acquire the row lock out of order. */
const resetFloors = (window: ResetWindow, table?: typeof orgUsageQuota | typeof orgMemberQuota) => {
  if (window === 'all') {
    const floor = table
      ? sql`greatest(${table.fiveHourFrom}, ${table.sevenDayFrom}, ${table.monthFrom}, statement_timestamp())`
      : sql`statement_timestamp()`
    return { fiveHourFrom: floor, sevenDayFrom: floor, monthFrom: floor }
  }
  const column = floorColumn[window]
  return { [column]: table ? sql`greatest(${table[column]}, statement_timestamp())` : sql`statement_timestamp()` }
}

/** Format the stored reset time for the audit log without losing microseconds. */
const resetInstant = (table: typeof orgUsageQuota | typeof orgMemberQuota, window: ResetWindow) =>
  sql<string>`to_char(${table[floorColumn[window]]} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** Reset the selected windows and audit the change while the caller holds the member's quota lock. */
export const resetMemberQuota = async (
  tx: QueryableDatabase,
  membershipId: string,
  userId: string,
  window: ResetWindow,
  actorId: string,
) => {
  await requireUsageQuotaSettings(tx)
  const writer: QuotaWriter = tx
  const [row] = await writer
    .insert(orgMemberQuota)
    .values({ membershipId, ...resetFloors(window) })
    .onConflictDoUpdate({ target: orgMemberQuota.membershipId, set: resetFloors(window, orgMemberQuota) })
    .returning({ countFrom: resetInstant(orgMemberQuota, window) })
  await insertAuditEvent(tx, {
    action: 'usage_quota.reset',
    outcome: 'success',
    actor: { type: 'user', id: actorId },
    target: { type: 'user', id: userId },
    metadata: { window, countFrom: row.countFrom },
  })
}

/** An organization reset advances one row regardless of the number of members. */
const resetUsageQuota = (database: typeof DbType, { target, window }: ResetUsageQuotaBody, actorId: string) =>
  database.transaction(async (tx) => {
    if (target.kind === 'member') {
      await lockInferenceQuota(tx, target.userId)
      const membershipId = await findMembershipId(tx, target.userId)
      const [member] = await tx.select({ anonymous: user.isAnonymous }).from(user).where(eq(user.id, target.userId))
      if (!member || member.anonymous) {
        throw new APIError('NOT_FOUND', { code: 'MEMBER_NOT_FOUND' })
      }
      return resetMemberQuota(tx, membershipId, target.userId, window, actorId)
    }
    const orgId = getCurrentOrganizationId()
    const writer: QuotaWriter = tx
    const [row] = await writer
      .update(orgUsageQuota)
      .set(resetFloors(window, orgUsageQuota))
      .where(eq(orgUsageQuota.orgId, orgId))
      .returning({ countFrom: resetInstant(orgUsageQuota, window) })
    if (!row) {
      throw unavailable()
    }
    await insertAuditEvent(tx, {
      action: 'usage_quota.reset',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'organization', id: orgId },
      metadata: { window, countFrom: row.countFrom },
    })
  })

/** Manage rolling limits and reset a member's or the organization's counted spend. */
export const createUsageQuotaAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-quota-admin-routes', auth, database)
    .get('/admin/usage-quotas', ({ set }) => {
      set.headers['cache-control'] = 'private, no-store'
      return requireUsageQuotaSettings(database)
    })
    .patch('/admin/usage-quotas', ({ body, user }) => updateUsageQuotas(database, body, user.id), {
      body: usageQuotaPatchBody,
    })
    .post(
      '/admin/usage-resets',
      async ({ credential, status, body, user, set }) => {
        if (credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        await resetUsageQuota(database, body, user.id)
        set.status = 204
      },
      { body: resetUsageQuotaBody },
    )
