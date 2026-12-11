/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { defaultModelId, defaultModelImageSupport, defaultModels, defaultModelsVersion } from '@shared/defaults/models'
import { type ImageSupport, type SharedModel } from '@shared/models'
import { and, eq, isNotNull } from 'drizzle-orm'

/*
 * The built-in models are org models seeded once per slug (`catalog_model` is the slug). These reads
 * turn those rows back into what the app and the health checks consume: the `/config` lineup, the
 * per-caller deny list and the models the monitor probes. A deleted row stays in every read here, so
 * removing a model never soft-deletes a synced row on a device.
 */

type SelectDatabase = Pick<QueryableDatabase, 'select'>

type OrgModelRow = typeof orgModel.$inferSelect

/** A seeded model with the connection it runs on; null when it has none (the env key was never set). */
export type BuiltinModel = {
  row: OrgModelRow
  connection: { provider: string; origin: string; enabled: boolean; deletedAt: Date | null } | null
}

/** The `/config` models payload, shaped like the bundle's. */
export type ConfigModels = {
  version: number
  defaultModelId: string
  data: SharedModel[]
  imageSupport: Record<string, ImageSupport>
}

/** The `/config` models payload of the bundle itself: what a deployment with no admin change ships. */
export const bundleConfigModels: ConfigModels = {
  version: defaultModelsVersion,
  defaultModelId,
  data: [...defaultModels],
  imageSupport: defaultModelImageSupport,
}

/** The seeded models, live and deleted, in the bundle's order; slugs the bundle dropped follow by age. */
export const listBuiltinModels = async (database: SelectDatabase): Promise<BuiltinModel[]> => {
  const rows = await database
    .select({
      row: orgModel,
      connection: {
        provider: orgProviderConnection.provider,
        origin: orgProviderConnection.origin,
        enabled: orgProviderConnection.enabled,
        deletedAt: orgProviderConnection.deletedAt,
      },
    })
    .from(orgModel)
    .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(and(eq(orgModel.orgId, getCurrentOrganizationId()), isNotNull(orgModel.catalogModel)))
  const bundleIndex = (model: BuiltinModel) => {
    const index = defaultModels.findIndex(({ model: slug }) => slug === model.row.catalogModel)
    return index === -1 ? defaultModels.length : index
  }
  return rows
    .map(({ row, connection }) => ({ row, connection: connection?.provider ? connection : null }))
    .sort(
      (a, b) =>
        bundleIndex(a) - bundleIndex(b) ||
        a.row.createdAt.getTime() - b.row.createdAt.getTime() ||
        a.row.id.localeCompare(b.row.id),
    )
}

/**
 * Whether an admin has left the model on: not removed, on, and on a connection that is not removed or off.
 * A model with no connection counts as on: that is a key never set, not an admin's choice, and it fails at
 * call time as it does without org models.
 */
export const isBuiltinModelOn = ({ row, connection }: BuiltinModel) =>
  row.deletedAt === null &&
  row.enabled &&
  (connection === null || (connection.deletedAt === null && connection.enabled))

const flag = (value: boolean) => (value ? 1 : 0)

/** A seeded row as the bundle writes it: the slug is `model`, and the UI presents Tinfoil models as Thunderbolt's. */
const toSharedModel = ({ row, connection }: BuiltinModel): SharedModel => {
  const bundled = defaultModels.find(({ model }) => model === row.catalogModel)
  const provider = connection ? connection.provider : (bundled?.provider ?? 'thunderbolt')
  return {
    id: row.id,
    provider: provider === 'tinfoil' ? 'tinfoil' : 'thunderbolt',
    name: row.name ?? bundled?.name ?? row.catalogModel!,
    model: row.catalogModel!,
    url: null,
    isSystem: 1,
    enabled: 1,
    toolUsage: flag(row.toolUsage),
    isConfidential: flag(row.isConfidential),
    startWithReasoning: flag(row.startWithReasoning),
    supportsParallelToolCalls: flag(row.supportsParallelToolCalls),
    contextWindow: row.contextWindow,
    deletedAt: null,
    defaultHash: null,
    vendor: row.vendor,
    description: row.description,
    userId: null,
  }
}

/** The ms epoch of the latest write to a seeded row, which only grows and is above any bundled version. */
const changedVersion = (models: BuiltinModel[]) => Math.max(...models.map(({ row }) => row.updatedAt.getTime()))

/** The coded default while it can be used by everyone, else the first model that can, else the coded one. */
const configDefaultModelId = (models: BuiltinModel[]) => {
  const usable = models.filter((model) => isBuiltinModelOn(model) && model.row.visibility === 'everyone')
  return usable.some(({ row }) => row.id === defaultModelId) ? defaultModelId : (usable[0]?.row.id ?? defaultModelId)
}

/**
 * The models lineup `/config` ships. While no admin has written a seeded row it is the bundle itself, as on
 * a deployment without org models, so a release's content and version reach every device. After the first
 * admin write the rows are the lineup, at the epoch of the latest write; the seed never re-reads a slug, so a
 * later bundle change no longer reaches that deployment.
 */
export const getConfigModels = async (database: SelectDatabase): Promise<ConfigModels> => {
  const models = (await listBuiltinModels(database)).filter(({ row }) => row.name !== null)
  const defaultId = configDefaultModelId(models)
  if (models.every(({ row }) => row.updatedAt <= row.createdAt)) {
    return { ...bundleConfigModels, defaultModelId: defaultId }
  }
  return {
    version: changedVersion(models),
    defaultModelId: defaultId,
    data: models.map(toSharedModel),
    imageSupport: Object.fromEntries(
      models.flatMap(({ row }) => (row.imageSupport ? [[row.id, row.imageSupport] as const] : [])),
    ),
  }
}

/**
 * The slugs an admin's choice keeps this caller from using: the model is removed or off, its connection is
 * removed or off, or it is members-only and the caller is no member. A model with no connection is not listed.
 */
export const listDisabledBuiltinModels = async (
  database: SelectDatabase,
  { isMember }: { isMember: boolean },
): Promise<string[]> =>
  (await listBuiltinModels(database))
    .filter((model) => !isBuiltinModelOn(model) || (model.row.visibility === 'members' && !isMember))
    .map(({ row }) => row.catalogModel!)

/** What the health check probes: the seeded model's slug and the managed identity it runs as. */
export type ProbeTarget = { model: string; identity: { provider: 'anthropic' | 'tinfoil'; model: string } }

/**
 * The seeded models to probe: not removed or off, on a connection that is not removed or off. A model with
 * no connection is probed as the provider the bundle runs it on, and fails as not configured. A model on
 * another provider is not probed, since the probe only dials the deployment's Anthropic and Tinfoil.
 * `slug` narrows to one model.
 */
export const listProbeTargets = async (database: SelectDatabase, slug?: string): Promise<ProbeTarget[]> =>
  (await listBuiltinModels(database)).flatMap((model) => {
    const { row, connection } = model
    if (slug !== undefined && row.catalogModel !== slug) {
      return []
    }
    if (!isBuiltinModelOn(model) || !row.model) {
      return []
    }
    const bundled = defaultModels.find(({ model: bundledSlug }) => bundledSlug === row.catalogModel)
    const provider = connection ? connection.provider : bundled?.provider === 'tinfoil' ? 'tinfoil' : 'anthropic'
    return provider === 'anthropic' || provider === 'tinfoil'
      ? [{ model: row.catalogModel!, identity: { provider, model: row.model } }]
      : []
  })

/** Whether a seeded model has this slug, removed or not, so `?model=` can tell a missing slug from a skipped one. */
export const hasBuiltinModel = async (database: SelectDatabase, slug: string) =>
  (await listBuiltinModels(database)).some(({ row }) => row.catalogModel === slug)
