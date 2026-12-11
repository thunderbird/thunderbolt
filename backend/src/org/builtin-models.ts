/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgModel, orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { defaultModelId, defaultModels, defaultModelsVersion } from '@shared/defaults/models'
import { type ImageSupport, type SharedModel } from '@shared/models'
import { isOrgCreatableProvider } from '@shared/org-connections'
import { orgModelWires } from '@shared/org-models'
import { and, eq, isNotNull, type SQL } from 'drizzle-orm'
import { fallbackContextWindow } from './models'

/*
 * The built-in models are org models seeded once per slug (`catalog_model` is the slug). These reads
 * turn the org models back into what the app and the health checks consume: the `/config` lineup, which
 * is every model the caller may use, and the models the monitor probes.
 */

type SelectDatabase = Pick<QueryableDatabase, 'select'>

type OrgModelRow = typeof orgModel.$inferSelect

/** A seeded model with the connection it runs on; null when it has none (the env key was never set). */
export type BuiltinModel = {
  row: OrgModelRow
  connection: {
    provider: string
    origin: string
    enabled: boolean
    deletedAt: Date | null
    createdAt: Date
    updatedAt: Date
  } | null
}

/** The `/config` models payload, shaped like the bundle's. */
export type ConfigModels = {
  version: number
  defaultModelId: string
  data: SharedModel[]
  imageSupport: Record<string, ImageSupport>
}

const selectModelRows = async (database: SelectDatabase, extraWhere?: SQL): Promise<BuiltinModel[]> => {
  const rows = await database
    .select({
      row: orgModel,
      connection: {
        provider: orgProviderConnection.provider,
        origin: orgProviderConnection.origin,
        enabled: orgProviderConnection.enabled,
        deletedAt: orgProviderConnection.deletedAt,
        createdAt: orgProviderConnection.createdAt,
        updatedAt: orgProviderConnection.updatedAt,
      },
    })
    .from(orgModel)
    .leftJoin(orgProviderConnection, eq(orgProviderConnection.id, orgModel.providerConnectionId))
    .where(and(eq(orgModel.orgId, getCurrentOrganizationId()), extraWhere))
  return rows.map(({ row, connection }) => ({ row, connection: connection?.provider ? connection : null }))
}

const bundleIndex = (model: BuiltinModel) => {
  const index = defaultModels.findIndex(({ model: slug }) => slug === model.row.catalogModel)
  return index === -1 ? defaultModels.length : index
}

const byAge = (a: BuiltinModel, b: BuiltinModel) =>
  a.row.createdAt.getTime() - b.row.createdAt.getTime() || a.row.id.localeCompare(b.row.id)

/** The seeded models, live and deleted, in the bundle's order; slugs the bundle dropped follow by age. */
export const listBuiltinModels = async (database: SelectDatabase): Promise<BuiltinModel[]> =>
  (await selectModelRows(database, isNotNull(orgModel.catalogModel))).sort(
    (a, b) => bundleIndex(a) - bundleIndex(b) || byAge(a, b),
  )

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

/**
 * A model as the app stores it: a Thunderbolt-hosted row, except Tinfoil's, which the UI also presents as
 * Thunderbolt's. A seeded row ships its slug as `model` and an admin one its upstream id.
 */
const toSharedModel = ({ row, connection }: BuiltinModel): SharedModel => {
  const bundled = defaultModels.find(({ model }) => model === row.catalogModel)
  const provider = connection ? connection.provider : (bundled?.provider ?? 'thunderbolt')
  return {
    id: row.id,
    provider: provider === 'tinfoil' ? 'tinfoil' : 'thunderbolt',
    name: row.name ?? bundled?.name ?? row.catalogModel!,
    model: row.catalogModel ?? row.model!,
    url: null,
    isSystem: 1,
    enabled: 1,
    toolUsage: flag(row.toolUsage),
    isConfidential: flag(row.isConfidential),
    startWithReasoning: flag(row.startWithReasoning),
    supportsParallelToolCalls: flag(row.supportsParallelToolCalls),
    contextWindow: row.contextWindow ?? fallbackContextWindow,
    deletedAt: null,
    defaultHash: null,
    vendor:
      connection && isOrgCreatableProvider(connection.provider) && orgModelWires[connection.provider] === 'anthropic'
        ? 'anthropic'
        : row.vendor,
    description: row.description,
    userId: null,
  }
}

/** Whether `/config` ships the model to this caller: on, and for a members-only one the caller is a member. */
const isShippedTo = (model: BuiltinModel, { isMember }: { isMember: boolean }) => {
  const { row, connection } = model
  if (!isBuiltinModelOn(model) || (row.visibility === 'members' && !isMember)) {
    return false
  }
  return row.origin === 'deployment' || (connection !== null && isOrgCreatableProvider(connection.provider))
}

/** Seeded models in the bundle's order, then admin ones by name. */
const byConfigOrder = (a: BuiltinModel, b: BuiltinModel) => {
  const seeded = (model: BuiltinModel) => (model.row.catalogModel === null ? 1 : 0)
  if (seeded(a) !== seeded(b)) {
    return seeded(a) - seeded(b)
  }
  return a.row.catalogModel === null
    ? (a.row.name ?? '').localeCompare(b.row.name ?? '') || a.row.id.localeCompare(b.row.id)
    : bundleIndex(a) - bundleIndex(b) || byAge(a, b)
}

/**
 * Whether no admin has changed a model: no admin-added row exists in any state, and no seeded row or the
 * connection it is bound to has been written since it was created.
 */
const isUntouched = (models: BuiltinModel[]) =>
  models.every(
    ({ row, connection }) =>
      row.origin === 'deployment' &&
      row.updatedAt <= row.createdAt &&
      (connection === null || connection.updatedAt <= connection.createdAt),
  )

/**
 * The ms epoch of the latest write to any model or to a connection one is bound to, deleted models included.
 * It only grows and is above any bundled version. A connection toggle leaves the model rows alone, so it counts.
 */
const changedVersion = (models: BuiltinModel[]) =>
  Math.max(...models.flatMap(({ row, connection }) => [row.updatedAt.getTime(), connection?.updatedAt.getTime() ?? 0]))

/** The coded default while the caller can use it, else the first model they can, else the coded one. */
const configDefaultModelId = (shipped: BuiltinModel[]) =>
  shipped.some(({ row }) => row.id === defaultModelId) ? defaultModelId : (shipped[0]?.row.id ?? defaultModelId)

/**
 * The models lineup `/config` ships to a caller: every model they may use, whoever added it. While no admin
 * has changed a model the version is `defaultModelsVersion`, so a release's added slugs reach every device.
 * After that it is the epoch of the latest change, and a member's is one higher, because a device keeps the
 * highest version it applied and a signed-out or expired-token read of the same rows must not overwrite what
 * a member's device already took.
 */
export const getConfigModels = async (
  database: SelectDatabase,
  { isMember }: { isMember: boolean },
): Promise<ConfigModels> => {
  const named = (await selectModelRows(database)).filter(({ row }) => row.name !== null)
  const shipped = named.filter((model) => isShippedTo(model, { isMember })).sort(byConfigOrder)
  const version = isUntouched(named) ? defaultModelsVersion : changedVersion(named) + (isMember ? 1 : 0)
  return {
    version,
    defaultModelId: configDefaultModelId(shipped),
    data: shipped.map(toSharedModel),
    imageSupport: Object.fromEntries(
      shipped.flatMap(({ row }) => (row.imageSupport ? [[row.id, row.imageSupport] as const] : [])),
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
