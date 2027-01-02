/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import { orgAdminCreatableProviderTypes, orgProviderTypes } from '@shared/org-connections'
import { t } from 'elysia'
import {
  createOrgProviderConnection,
  deleteOrgProviderConnection,
  listOrgProviderConnections,
  listRemovedOrgConnections,
  testOrgProviderConnection,
  updateOrgProviderConnection,
} from './connections'
import { sanitizeOrgSecretRequestError } from './secrets'
import type { OrgUpstreamDeps } from './upstream'

const id = t.String({ maxLength: 255 })
const name = t.String({ minLength: 1, maxLength: 100 })
const url = t.String({ minLength: 1, maxLength: 2048 })
const apiKey = t.String({ minLength: 1, maxLength: 4096 })
const provider = t.Union(orgAdminCreatableProviderTypes.map((type) => t.Literal(type)))
// Adding back a removed deployment connection names its provider, which admins can't otherwise create.
const anyProvider = t.Union(orgProviderTypes.map((type) => t.Literal(type)))

export const createOrgConnectionBody = t.Object(
  { provider: anyProvider, name, url: t.Optional(url), apiKey: t.Optional(apiKey), restoreId: t.Optional(id) },
  { additionalProperties: false },
)

export const updateOrgConnectionBody = t.Object(
  {
    name: t.Optional(name),
    url: t.Optional(url),
    expectedUrl: t.Optional(url),
    apiKey: t.Optional(t.Union([apiKey, t.Null()])),
    enabled: t.Optional(t.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
)

export const testOrgConnectionBody = t.Object(
  {
    provider,
    url: t.Optional(url),
    expectedUrl: t.Optional(url),
    apiKey: t.Optional(apiKey),
    connectionId: t.Optional(id),
  },
  { additionalProperties: false },
)

/**
 * The admin routes for provider connections: list, removed deployment connections, create (or add back), edit, remove and test. Bodies carry keys,
 * so a body that fails validation is answered and logged without its content.
 */
export const createOrgConnectionAdminRoutes = (auth: Auth, database: typeof DbType, deps: OrgUpstreamDeps = {}) =>
  createAdminRoutes('org-connection-admin-routes', auth, database, sanitizeOrgSecretRequestError)
    .get('/admin/org-connections', async () => ({ items: await listOrgProviderConnections(database) }))
    .get('/admin/org-connections/removed', async () => ({ items: await listRemovedOrgConnections(database) }))
    .post(
      '/admin/org-connections',
      ({ body, user }) => createOrgProviderConnection(database, { ...body, actorId: user.id }, deps),
      { body: createOrgConnectionBody },
    )
    .post('/admin/org-connections/test', ({ body }) => testOrgProviderConnection(database, body, deps), {
      body: testOrgConnectionBody,
    })
    .patch(
      '/admin/org-connections/:id',
      ({ params, body, user }) =>
        updateOrgProviderConnection(database, { id: params.id, ...body, actorId: user.id }, deps),
      {
        params: t.Object({ id }),
        body: updateOrgConnectionBody,
      },
    )
    .delete(
      '/admin/org-connections/:id',
      async ({ params, user, set }) => {
        await deleteOrgProviderConnection(database, { id: params.id, actorId: user.id })
        set.status = 204
      },
      { params: t.Object({ id }) },
    )
