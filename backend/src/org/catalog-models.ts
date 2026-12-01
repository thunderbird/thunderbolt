/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { resolveManagedDirectRuntime } from '@/inference/managed-models'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { defaultModels, type SharedModel } from '@shared/defaults/models'
import type { OrgCatalogModel } from '@shared/org-catalog-models'
import { APIError } from 'better-auth'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'

/*
 * The on/off switch of each built-in (catalog) model, stored as an `org_model` row with
 * `origin = 'deployment'` keyed by its slug. A missing row reads as on, and a row is never deleted,
 * so prices and spend limits keep their slug. A switch applies to everyone, anonymous users
 * included, so a refusal is not an access decision and is not audited.
 */

/** A 404 `ORG_MODEL_NOT_FOUND`: the slug is no built-in model. */
const catalogModelNotFound = () =>
  new APIError('NOT_FOUND', { message: 'Model not found', code: 'ORG_MODEL_NOT_FOUND' })

/** The deployment provider a built-in model runs on. */
const catalogModelProvider = (model: SharedModel) =>
  model.provider === 'tinfoil' ? 'tinfoil' : (resolveManagedDirectRuntime(model.model)?.provider ?? null)

const catalogSwitchWhere = (slug?: string) =>
  and(
    eq(orgModel.orgId, getCurrentOrganizationId()),
    eq(orgModel.origin, 'deployment'),
    isNull(orgModel.deletedAt),
    slug === undefined ? isNotNull(orgModel.catalogModel) : eq(orgModel.catalogModel, slug),
  )

/** The catalog slugs the admin turned off, for every caller, anonymous ones included. */
export const listDisabledCatalogModels = async (database: Pick<QueryableDatabase, 'select'>): Promise<string[]> => {
  const rows = await database
    .select({ slug: orgModel.catalogModel })
    .from(orgModel)
    .where(and(catalogSwitchWhere(), eq(orgModel.enabled, false)))
  return rows.map(({ slug }) => slug!)
}

/** Whether the built-in model `slug` is on. A slug with no switch row, a legacy one included, reads as on. */
export const isCatalogModelEnabled = async (database: Pick<QueryableDatabase, 'select'>, slug: string) => {
  const [row] = await database.select({ enabled: orgModel.enabled }).from(orgModel).where(catalogSwitchWhere(slug))
  return row?.enabled ?? true
}

/** The built-in models `/config` ships, each with its switch and the deployment connection it runs on. */
export const listCatalogModels = async (database: QueryableDatabase): Promise<OrgCatalogModel[]> => {
  const [disabled, connections] = await Promise.all([
    listDisabledCatalogModels(database),
    database
      .select({
        id: orgProviderConnection.id,
        provider: orgProviderConnection.provider,
        enabled: orgProviderConnection.enabled,
      })
      .from(orgProviderConnection)
      .where(
        and(
          eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
          eq(orgProviderConnection.origin, 'deployment'),
          isNull(orgProviderConnection.deletedAt),
        ),
      ),
  ])
  return defaultModels.flatMap((model) => {
    const provider = catalogModelProvider(model)
    if (!provider) {
      return []
    }
    const connection = connections.find((row) => row.provider === provider)
    return [
      {
        slug: model.model,
        name: model.name,
        description: model.description,
        transport: provider === 'tinfoil' ? 'tinfoil' : 'direct',
        provider,
        enabled: !disabled.includes(model.model),
        connection: connection ? { id: connection.id, enabled: connection.enabled } : null,
      },
    ]
  })
}

/**
 * Turn a built-in model on or off for everyone. The first switch writes the row; a change that changes nothing
 * writes nothing. An unknown slug is a 404 `ORG_MODEL_NOT_FOUND`.
 */
export const setCatalogModelEnabled = async (
  database: typeof DbType,
  { slug, enabled, actorId }: { slug: string; enabled: boolean; actorId: string },
): Promise<OrgCatalogModel> => {
  if (!defaultModels.some((model) => model.model === slug && catalogModelProvider(model))) {
    throw catalogModelNotFound()
  }
  await database.transaction(async (tx) => {
    const [current] = await tx
      .select({ enabled: orgModel.enabled })
      .from(orgModel)
      .where(catalogSwitchWhere(slug))
      .for('update')
    const wasEnabled = current?.enabled ?? true
    if (wasEnabled === enabled) {
      return
    }
    // A concurrent first switch writes the row first: this one then changes nothing, and records nothing.
    const [row] = await tx
      .insert(orgModel)
      .values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        origin: 'deployment',
        catalogModel: slug,
        enabled,
        createdBy: actorId,
      })
      .onConflictDoUpdate({
        target: [orgModel.orgId, orgModel.catalogModel],
        targetWhere: sql`${orgModel.catalogModel} is not null`,
        set: { enabled, deletedAt: null },
        setWhere: sql`${orgModel.enabled} <> ${enabled} or ${orgModel.deletedAt} is not null`,
      })
      .returning()
    if (!row) {
      return
    }
    await insertAuditEvent(tx, {
      action: 'org_model.updated',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_model', id: row.id },
      changes: { enabled: { from: wasEnabled, to: enabled } },
      metadata: { catalogModel: slug },
    })
  })
  const item = (await listCatalogModels(database)).find((model) => model.slug === slug)
  if (!item) {
    throw catalogModelNotFound()
  }
  return item
}
