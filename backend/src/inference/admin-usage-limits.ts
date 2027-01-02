/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType, QueryableDatabase } from '@/db/client'
import { identityConnection, localGroup, orgMembership, orgUsageLimit, scimGroup, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import { findMembershipId, groupNotFound, liveScimConnection } from '@/identity/admin/groups'
import {
  beforeTimestampCursor,
  decodeTimestampCursor,
  exactTimestamp,
  pageQuery,
  toPage,
} from '@/identity/admin/pagination'
import { invalidCursor } from '@/identity/admin/route-helpers'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import {
  adminPageMaxSize,
  adminPageSize,
  type UsageLimitTargetView,
  type UsageLimitView as UsageLimitWireView,
} from '@shared/admin-api'
import { usageUserIdMaxLength } from '@shared/timestamp-bounds'
import { usageLimitBulkMaxMembers, usageLimitMaxCents } from '@shared/usage-limits'
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { type Static, t } from 'elysia'

/*
 * Monthly usage limits an admin sets on a member or a group. A limit is hard-deleted when removed, and each change
 * writes a `usage_limit.updated` event, so the audit log keeps the history.
 */

// Postgres text cannot hold a NUL, so an id with one is a 422 rather than a database error.
// Group ids share the user-id length bound.
export const usageId = t.String({ minLength: 1, maxLength: usageUserIdMaxLength, pattern: '^[^\\u0000]*$' })
const monthlyLimitCents = t.Union([t.Integer({ minimum: 1, maximum: usageLimitMaxCents }), t.Null()])

export const setUsageLimitBody = t.Object(
  {
    target: t.Union([
      t.Object({ kind: t.Literal('member'), userId: usageId }, { additionalProperties: false }),
      t.Object({ kind: t.Literal('group'), groupId: usageId }, { additionalProperties: false }),
    ]),
    monthlyLimitCents,
  },
  { additionalProperties: false },
)

export const setMemberUsageLimitsBody = t.Object(
  {
    userIds: t.Array(usageId, { minItems: 1, maxItems: usageLimitBulkMaxMembers, uniqueItems: true }),
    monthlyLimitCents,
  },
  { additionalProperties: false },
)

/** The wire view before JSON turns `updatedAt` into a string. */
export type UsageLimitView = Omit<UsageLimitWireView, 'updatedAt'> & { updatedAt: Date }

export const usageLimitListQuery = t.Object({
  ...pageQuery,
  kind: t.Optional(t.Union([t.Literal('member'), t.Literal('group')])),
  userIds: t.Optional(t.ArrayQuery(usageId, { maxItems: adminPageMaxSize })),
})

/** The limits of one kind, or of both, as `kind` picks; a member limit also needs its member to stay in the org. */
const limitKind = (kind: 'member' | 'group' | undefined) => {
  const member = isNotNull(user.id)
  const group = or(isNotNull(localGroup.id), and(isNotNull(scimGroup.id), isNotNull(identityConnection.id)))
  return kind === 'member' ? member : kind === 'group' ? group : or(member, group)
}

/**
 * A page of the org's limits, newest change first. `kind` keeps one kind of limit, and `userIds` keeps those members'
 * limits. A limit on a SCIM group no longer synced never applies and is left out.
 */
export const listUsageLimits = async (
  database: QueryableDatabase,
  { cursor, limit = adminPageSize, kind, userIds }: Static<typeof usageLimitListQuery>,
): Promise<{ limits: UsageLimitView[]; nextCursor: string | null }> => {
  const after = cursor === undefined ? undefined : decodeTimestampCursor(cursor)
  if (after === null) {
    throw invalidCursor()
  }
  const rows = await database
    .select({
      id: orgUsageLimit.id,
      cursorAt: exactTimestamp(orgUsageLimit.updatedAt),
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
    .where(
      and(
        eq(orgUsageLimit.orgId, getCurrentOrganizationId()),
        limitKind(kind),
        userIds === undefined ? undefined : inArray(user.id, userIds),
        after ? beforeTimestampCursor(orgUsageLimit.updatedAt, orgUsageLimit.id, after) : undefined,
      ),
    )
    .orderBy(desc(orgUsageLimit.updatedAt), desc(orgUsageLimit.id))
    .limit(limit + 1)
  const page = toPage(rows, limit, (row) => [row.cursorAt, row.id])
  return {
    nextCursor: page.nextCursor,
    limits: page.items.flatMap(({ monthlyLimitCents, updatedAt, ...row }): UsageLimitView[] => {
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

type UsageLimitChange = Static<typeof setUsageLimitBody> & { actorId: string }

/**
 * Set a target's limit, or remove it with null, in the caller's transaction. A change to nothing writes nothing and
 * records nothing.
 */
export const applyUsageLimit = async (
  tx: QueryableDatabase,
  { target, monthlyLimitCents, actorId }: UsageLimitChange,
  validateRaise?: () => Promise<number>,
) => {
  const resolved = await resolveTarget(tx, target)
  // Two admins changing one target wait on each other, so each reads the limit the other left. The lock works
  // before the target has a row. `hashtext` is 32 bits, so two targets can share a lock and then only wait.
  const lockKey = `usage-limit:${getCurrentOrganizationId()}:${resolved.audit.type}:${resolved.audit.id}`
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`)
  // A request can raise a group-derived limit even when this member has no override yet.
  const previousLimit = await validateRaise?.()
  const [current] = await tx
    .select({ monthlyLimitCents: orgUsageLimit.monthlyLimitCents })
    .from(orgUsageLimit)
    .where(targetWhere(resolved))
  const from = current?.monthlyLimitCents ?? null
  if (from === monthlyLimitCents) {
    return previousLimit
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
  return previousLimit
}

/** Set a target's limit, or remove it with null. */
export const setUsageLimit = (database: typeof DbType, change: UsageLimitChange) =>
  database.transaction((tx) => applyUsageLimit(tx, change))

/** Give several members the same limit, or remove each one's own with null. One id that is not a member refuses all. */
export const setMemberUsageLimits = (
  database: typeof DbType,
  { userIds, monthlyLimitCents, actorId }: Static<typeof setMemberUsageLimitsBody> & { actorId: string },
) =>
  database.transaction(async (tx) => {
    // Sorted, so two overlapping calls take their locks in the same order and cannot deadlock.
    for (const userId of [...userIds].sort()) {
      await applyUsageLimit(tx, { target: { kind: 'member', userId }, monthlyLimitCents, actorId })
    }
  })

/** `GET` and `PUT /admin/usage-limits`: the org's limits, and setting or removing one; `PUT …/members` sets many. */
export const createUsageLimitAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('usage-limit-admin-routes', auth, database)
    .get('/admin/usage-limits', ({ query }) => listUsageLimits(database, query), { query: usageLimitListQuery })
    .put(
      '/admin/usage-limits',
      async ({ body, user, set }) => {
        await setUsageLimit(database, { ...body, actorId: user.id })
        set.status = 204
      },
      { body: setUsageLimitBody },
    )
    .put(
      '/admin/usage-limits/members',
      async ({ body, user, set }) => {
        await setMemberUsageLimits(database, { ...body, actorId: user.id })
        set.status = 204
      },
      { body: setMemberUsageLimitsBody },
    )
