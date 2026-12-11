/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { opusModelId } from '@/inference/managed-models'
import type { db as DbType } from '@/db/client'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { defaultModelImageSupport, defaultModels } from '@shared/defaults/models'
import { type SharedModel } from '@shared/models'
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import type { DeploymentProvider } from './deployment-providers'

/*
 * The built-in models, copied once per slug into org models as deployment rows. Only a slug with no
 * row (removed ones included) is inserted, so an admin's edit or removal is never overwritten and a
 * slug added to the bundle later is seeded on its first deploy.
 */

/** Opus's upstream id and output limit, which the bundle does not carry. */
const opusSeed = { model: opusModelId, maxOutputTokens: 128_000 }

/** The connection provider a bundled model runs on. */
const connectionProviderOf = (model: SharedModel): DeploymentProvider =>
  model.provider === 'tinfoil' ? 'tinfoil' : 'anthropic'

/** The row's `model`: the upstream id the connection is called with. */
const upstreamModelOf = (model: SharedModel) => (model.provider === 'tinfoil' ? model.model : opusSeed.model)

const maxOutputTokensOf = (model: SharedModel) => (model.provider === 'tinfoil' ? null : opusSeed.maxOutputTokens)

/** The live deployment connection ids by provider, on or off, with or without a key. */
const liveDeploymentConnectionIds = async (database: typeof DbType) => {
  const rows = await database
    .select({ id: orgProviderConnection.id, provider: orgProviderConnection.provider })
    .from(orgProviderConnection)
    .where(
      and(
        eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
        eq(orgProviderConnection.origin, 'deployment'),
        isNull(orgProviderConnection.deletedAt),
      ),
    )
  return new Map(rows.map(({ id, provider }) => [provider, id]))
}

const settingsOf = (model: SharedModel, connectionId: string | null) => ({
  providerConnectionId: connectionId,
  name: model.name,
  model: upstreamModelOf(model),
  vendor: model.vendor,
  description: model.description,
  contextWindow: model.contextWindow,
  toolUsage: model.toolUsage === 1,
  isConfidential: model.isConfidential === 1,
  startWithReasoning: model.startWithReasoning === 1,
  supportsParallelToolCalls: model.supportsParallelToolCalls === 1,
  imageSupport: defaultModelImageSupport[model.id] ?? null,
  maxOutputTokens: maxOutputTokensOf(model),
})

/**
 * Seed the bundled models into org models, once per slug. Runs at boot after the deployment import,
 * so a model's connection exists when its key was set. A row with no settings yet (a switch row) is
 * filled in place, and a seeded row with no connection is bound once its connection exists. Writes to
 * existing rows keep `updated_at`, so only an admin write marks a seeded row as changed.
 */
export const seedOrgModels = async (database: typeof DbType) => {
  const orgId = getCurrentOrganizationId()
  const connectionIds = await liveDeploymentConnectionIds(database)
  const existing = await database
    .select()
    .from(orgModel)
    .where(and(eq(orgModel.orgId, orgId), isNotNull(orgModel.catalogModel)))
  const bySlug = new Map(existing.map((row) => [row.catalogModel, row]))

  for (const model of defaultModels) {
    const connectionId = connectionIds.get(connectionProviderOf(model)) ?? null
    const row = bySlug.get(model.model)
    if (!row) {
      await database
        .insert(orgModel)
        .values({
          id: model.id,
          orgId,
          origin: 'deployment',
          catalogModel: model.model,
          visibility: 'everyone',
          enabled: model.enabled === 1,
          ...settingsOf(model, connectionId),
        })
        .onConflictDoNothing()
      continue
    }
    if (row.name === null) {
      await database
        .update(orgModel)
        .set({ id: model.id, visibility: 'everyone', ...settingsOf(model, connectionId), updatedAt: row.updatedAt })
        .where(eq(orgModel.id, row.id))
      continue
    }
    if (row.providerConnectionId === null && connectionId !== null) {
      await database
        .update(orgModel)
        .set({ providerConnectionId: connectionId, updatedAt: row.updatedAt })
        .where(eq(orgModel.id, row.id))
    }
  }
}
