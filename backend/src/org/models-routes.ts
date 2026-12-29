/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { maxPostgresInteger } from '@/db/limits'
import { createAdminRoutes } from '@/identity/admin-macro'
import { imageSupportValues } from '@shared/models'
import {
  maxOrgModelNameLength,
  maxOrgModelPriceUsdPerMTok,
  minOrgModelContextWindow,
  orgModelVisibilities,
} from '@shared/org-models'
import { t } from 'elysia'
import { getConfigModels } from './builtin-models'
import {
  createOrgModels,
  deleteOrgModel,
  listOrgModelCatalog,
  listOrgModelPrices,
  listOrgModels,
  testOrgModel,
  updateOrgModel,
} from './models'
import { getOrgPolicies } from './policies'
import type { OrgUpstreamDeps } from './upstream'

const id = t.String({ maxLength: 255 })
const name = t.String({ minLength: 1, maxLength: maxOrgModelNameLength })
/** An upstream model id: at least one character that isn't a space. */
const model = t.String({ minLength: 1, maxLength: 255, pattern: '\\S' })
const imageSupport = t.Union([...imageSupportValues.map((value) => t.Literal(value)), t.Null()])

/** Tokens; the column is a Postgres `integer`. */
const contextWindow = t.Integer({ minimum: minOrgModelContextWindow, maximum: maxPostgresInteger })
const visibility = t.Union(orgModelVisibilities.map((value) => t.Literal(value)))
const price = t.Number({ minimum: 0, maximum: maxOrgModelPriceUsdPerMTok })
/** USD per 1M tokens; an omitted `cacheRead` keeps the stored one and null clears it. */
const prices = t.Object(
  { input: price, output: price, cacheRead: t.Optional(t.Union([price, t.Null()])) },
  { additionalProperties: false },
)

export const createOrgModelsBodySchema = t.Object(
  {
    providerConnectionId: id,
    models: t.Array(
      t.Object(
        {
          model,
          name,
          toolUsage: t.Optional(t.Boolean()),
          imageSupport: t.Optional(imageSupport),
          contextWindow: t.Optional(contextWindow),
          visibility: t.Optional(visibility),
          prices: t.Optional(prices),
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
)

export const updateOrgModelBodySchema = t.Object(
  {
    name: t.Optional(name),
    model: t.Optional(model),
    toolUsage: t.Optional(t.Boolean()),
    enabled: t.Optional(t.Boolean()),
    visibility: t.Optional(visibility),
    prices: t.Optional(prices),
  },
  { additionalProperties: false, minProperties: 1 },
)

export const testOrgModelBodySchema = t.Object({ providerConnectionId: id, model }, { additionalProperties: false })

export const orgModelCatalogQuerySchema = t.Object({ providerConnectionId: id })

/**
 * The admin routes for org models: list, add, change, remove, and the connection's catalog and a
 * test, both read on the server with the connection's stored key. No route takes a key.
 */
export const createOrgModelAdminRoutes = (auth: Auth, database: typeof DbType, deps: OrgUpstreamDeps = {}) =>
  createAdminRoutes('org-model-admin-routes', auth, database)
    .get('/admin/org-models', async () => {
      const [items, config, policies] = await Promise.all([
        listOrgModels(database),
        getConfigModels(database, { isMember: true }),
        getOrgPolicies(database),
      ])
      return {
        items,
        pickedModelId: policies.default_model_id,
        defaultModelId: config.defaultModelId ?? null,
        fallbackModelId: config.data.find(({ id }) => id !== config.defaultModelId)?.id ?? null,
      }
    })
    .post(
      '/admin/org-models',
      async ({ body, user }) => ({ items: await createOrgModels(database, { ...body, actorId: user.id }) }),
      { body: createOrgModelsBodySchema },
    )
    .get('/admin/org-models/catalog', ({ query }) => listOrgModelCatalog(database, query.providerConnectionId, deps), {
      query: orgModelCatalogQuerySchema,
    })
    .get('/admin/org-models/prices', ({ query }) => listOrgModelPrices(database, query.providerConnectionId), {
      query: orgModelCatalogQuerySchema,
    })
    .post('/admin/org-models/test', ({ body }) => testOrgModel(database, body, deps), { body: testOrgModelBodySchema })
    .patch(
      '/admin/org-models/:id',
      ({ params, body, user }) => updateOrgModel(database, { id: params.id, patch: body, actorId: user.id }),
      { params: t.Object({ id }), body: updateOrgModelBodySchema },
    )
    .delete(
      '/admin/org-models/:id',
      async ({ params, user, set }) => {
        await deleteOrgModel(database, { id: params.id, actorId: user.id })
        set.status = 204
      },
      { params: t.Object({ id }) },
    )
