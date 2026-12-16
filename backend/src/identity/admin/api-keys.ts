/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminApiKeyConfigId, type Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { apikey, orgMembership } from '@/db/schema'
import { getCurrentAdapter, runWithTransaction } from '@better-auth/core/context'
import { and, desc, eq } from 'drizzle-orm'
import { adminApiKeyPermissions } from '../admin-macro'
import { createAuditEvent, insertAuditEvent } from '../audit/write'
import { getCurrentOrganizationId } from '../current-organization'

/** The admin keys of the current org's members, the only keys the admin key routes see. */
const adminKeyInOrg = () =>
  and(eq(apikey.configId, adminApiKeyConfigId), eq(orgMembership.orgId, getCurrentOrganizationId()))

/** The org's admin API keys, newest first, without their secret. */
export const listAdminApiKeys = (database: typeof DbType) =>
  database
    .select({
      id: apikey.id,
      name: apikey.name,
      start: apikey.start,
      ownerId: apikey.referenceId,
      createdAt: apikey.createdAt,
      expiresAt: apikey.expiresAt,
      lastUsedAt: apikey.lastRequest,
    })
    .from(apikey)
    .innerJoin(orgMembership, eq(orgMembership.userId, apikey.referenceId))
    .where(adminKeyInOrg())
    .orderBy(desc(apikey.createdAt))

/**
 * Issue an admin API key to `actorId`: under the admin key configuration, with the admin permission
 * and the default expiry. The plugin's write joins the transaction, so the key and its
 * `admin_api_key.issued` event commit together. Answers the key's secret, this once.
 */
export const issueAdminApiKey = async (auth: Auth, { actorId, name }: { actorId: string; name: string }) => {
  const { adapter } = await auth.$context
  const created = await runWithTransaction(adapter, async () => {
    // No headers: a server call, the only kind Better Auth lets set `permissions`.
    const key = await auth.api.createApiKey({
      body: { configId: adminApiKeyConfigId, userId: actorId, name, permissions: adminApiKeyPermissions },
    })
    await createAuditEvent(await getCurrentAdapter(adapter), {
      action: 'admin_api_key.issued',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'api_key', id: key.id },
      metadata: { name },
    })
    return key
  })
  return {
    id: created.id,
    name: created.name,
    key: created.key,
    start: created.start,
    ownerId: created.referenceId,
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
  }
}

/**
 * Delete one of the org's admin API keys, with its `admin_api_key.revoked` event. False when there
 * is no such admin key: a personal key is not this route's to touch.
 */
export const revokeAdminApiKey = (database: typeof DbType, { actorId, keyId }: { actorId: string; keyId: string }) =>
  database.transaction(async (tx) => {
    const [key] = await tx
      .select({ id: apikey.id })
      .from(apikey)
      .innerJoin(orgMembership, eq(orgMembership.userId, apikey.referenceId))
      .where(and(eq(apikey.id, keyId), adminKeyInOrg()))
    if (!key) {
      return false
    }
    await tx.delete(apikey).where(eq(apikey.id, key.id))
    await insertAuditEvent(tx, {
      action: 'admin_api_key.revoked',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'api_key', id: key.id },
    })
    return true
  })
