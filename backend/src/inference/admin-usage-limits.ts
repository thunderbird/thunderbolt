/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { identityConnection, localGroup, orgMembership, orgUsageLimit, scimGroup, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import { findMembershipId, groupNotFound, liveScimConnection } from '@/identity/admin/groups'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { UsageLimitTargetView, UsageLimitView as UsageLimitWireView } from '@shared/admin-api'
import { usageLimitMaxCents } from '@shared/usage-limits'
import { and, desc, eq } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { type Static, t } from 'elysia'

/*
 * Monthly usage limits an admin sets on a member or a group. A limit is hard-deleted when removed, and each change
 * writes a `usage_limit.updated` event, so the audit log keeps the history.
 */

const id = t.String({ minLength: 1, maxLength: 255 })

export const setUsageLimitBody = t.Object(
  {
    target: t.Union([
      t.Object({ kind: t.Literal('member'), userId: id }, { additionalProperties: false }),
      t.Object({ kind: t.Literal('group'), groupId: id }, { additionalProperties: false }),
    ]),
    monthlyLimitCents: t.Union([t.Integer({ minimum: 1, maximum: usageLimitMaxCents }), t.Null()]),
  },
  { additionalProperties: false },
)

/** The wire view before JSON turns `updatedAt` into a string. */
export type UsageLimitView = Omit<UsageLimitWireView, 'updatedAt'> & { updatedAt: Date }

/** Every limit of the org, newest change first. A limit on a SCIM group no longer synced never applies and is left out. */
export const listUsageLimits = async (database: QueryableDatabase): Promise<{ limits: UsageLimitView[] }> => {
  const rows = await database
    .select({
      userId: user.id,
      userName: user.name,
      email: user.email,
      localGroupId: localGroup.id,
      localGroupName: localGroup.name,
      scimGroupId: scimGroup.id,
      scimGroupName: scimGroup.displayName,
      scimConnectionId: identityConnection.id,
      monthlyLimitCents: orgUsageLimit.monthlyLimitCents,
      updatedAt: orgUsageLimit.updatedAt,
    })
    .from(orgUsageLimit)
    .leftJoin(orgMembership, eq(orgMembership.id, orgUsageLimit.membershipId))
    .leftJoin(user, eq(user.id, orgMembership.userId))
    .leftJoin(localGroup, eq(localGroup.id, orgUsageLimit.localGroupId))
    .leftJoin(scimGroup, eq(scimGroup.id, orgUsageLimit.scimGroupId))
    .leftJoin(identityConnection, liveScimConnection())
    .where(eq(orgUsageLimit.orgId, getCurrentOrganizationId()))
    .orderBy(desc(orgUsageLimit.updatedAt), orgUsageLimit.id)
  return {
    limits: rows.flatMap(({ monthlyLimitCents, updatedAt, ...row }): UsageLimitView[] => {
      const target: UsageLimitTargetView | null =
        row.userId !== null
          ? { kind: 'member', userId: row.userId, name: row.userName ?? '', email: row.email ?? '' }
          : row.localGroupId !== null
            ? { kind: 'group', groupId: row.localGroupId, name: row.localGroupName ?? '', source: 'local' }
            : row.scimGroupId !== null && row.scimConnectionId !== null
              ? { kind: 'group', groupId: row.scimGroupId, name: row.scimGroupName ?? '', source: 'scim' }
              : null
      return target ? [{ target, monthlyLimitCents, updatedAt }] : []
    }),
  }
}

type ResolvedTarget = {
  /** The row's target columns, as inserted. */
  values: Partial<Record<'membershipId' | 'localGroupId' | 'identityConnectionId' | 'scimGroupId', string>>
  /** The unique constraint the target's row is found by. */
  columns: PgColumn[]
  audit: { type: 'user' | 'local_group' | 'scim_group'; id: string }
  connectionId: string | null
}

/**
 * A target as the table stores it. A member must be the org's; a group is a local group of the org, else a SCIM
 * group on one of its active connections, as `loadMemberGroups` counts them. Anything else is a 404.
 */
const resolveTarget = async (
  database: QueryableDatabase,
  target: Static<typeof setUsageLimitBody>['target'],
): Promise<ResolvedTarget> => {
  const orgId = getCurrentOrganizationId()
  if (target.kind === 'member') {
    return {
      values: { membershipId: await findMembershipId(database, target.userId) },
      columns: [orgUsageLimit.orgId, orgUsageLimit.membershipId],
      audit: { type: 'user', id: target.userId },
      connectionId: null,
    }
  }
  const [local] = await database
    .select({ id: localGroup.id })
    .from(localGroup)
    .where(and(eq(localGroup.id, target.groupId), eq(localGroup.orgId, orgId)))
  if (local) {
    return {
      values: { localGroupId: local.id },
      columns: [orgUsageLimit.orgId, orgUsageLimit.localGroupId],
      audit: { type: 'local_group', id: local.id },
      connectionId: null,
    }
  }
  const [synced] = await database
    .select({ identityConnectionId: identityConnection.id })
    .from(scimGroup)
    .innerJoin(
      identityConnection,
      and(
        eq(identityConnection.orgId, orgId),
        eq(identityConnection.scimConnectionId, scimGroup.connectionId),
        eq(identityConnection.status, 'active'),
      ),
    )
    .where(and(eq(scimGroup.id, target.groupId), eq(scimGroup.provisioningDomainId, orgId)))
  if (!synced) {
    throw groupNotFound()
  }
  return {
    values: { identityConnectionId: synced.identityConnectionId, scimGroupId: target.groupId },
    columns: [orgUsageLimit.orgId, orgUsageLimit.identityConnectionId, orgUsageLimit.scimGroupId],
    audit: { type: 'scim_group', id: target.groupId },
    connectionId: synced.identityConnectionId,
  }
}

/** Matches the target's row: the target columns are set on no other kind of row, which the table's check holds. */
const targetWhere = ({ values }: ResolvedTarget) =>
  and(
    eq(orgUsageLimit.orgId, getCurrentOrganizationId()),
    ...Object.entries(values).map(([key, value]) => eq(orgUsageLimit[key as keyof ResolvedTarget['values']], value)),
  )

/** Set a target's limit, or remove it with null. A change to nothing writes nothing and records nothing. */
export const setUsageLimit = (
  database: typeof DbType,
  { target, monthlyLimitCents, actorId }: Static<typeof setUsageLimitBody> & { actorId: string },
) =>
  database.transaction(async (tx) => {
    const resolved = await resolveTarget(tx, target)
    const [current] = await tx
      .select({ monthlyLimitCents: orgUsageLimit.monthlyLimitCents })
      .from(orgUsageLimit)
      .where(targetWhere(resolved))
    const from = current?.monthlyLimitCents ?? null
    if (from === monthlyLimitCents) {
      return
    }
    if (monthlyLimitCents === null) {
      // Hard delete, like a resource grant: the audit event below keeps the history.
      await tx.delete(orgUsageLimit).where(targetWhere(resolved))
    } else {
      const row = { monthlyLimitCents, updatedBy: actorId, updatedAt: new Date() }
      await tx
        .insert(orgUsageLimit)
        .values({ id: crypto.randomUUID(), orgId: getCurrentOrganizationId(), ...resolved.values, ...row })
        .onConflictDoUpdate({ target: resolved.columns, set: row })
    }
    await insertAuditEvent(tx, {
      action: 'usage_limit.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: resolved.audit,
      connectionId: resolved.connectionId,
      changes: { monthlyLimitCents: { from, to: monthlyLimitCents } },
    })
  })

/** `GET` and `PUT /admin/usage-limits`: the org's limits, and setting or removing one. */
export const createUsageLimitAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-limit-admin-routes', auth, database)
    .get('/admin/usage-limits', () => listUsageLimits(database))
    .put(
      '/admin/usage-limits',
      async ({ body, user, set }) => {
        await setUsageLimit(database, { ...body, actorId: user.id })
        set.status = 204
      },
      { body: setUsageLimitBody },
    )
