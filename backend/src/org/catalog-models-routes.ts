/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import type { OrgCatalogModelsResponse } from '@shared/org-catalog-models'
import { t } from 'elysia'
import { listCatalogModels, setCatalogModelEnabled } from './catalog-models'

/** A switch change: only `enabled`. */
export const updateOrgCatalogModelBody = t.Object({ enabled: t.Boolean() }, { additionalProperties: false })

/** `GET /admin/catalog-models` and `PATCH /admin/catalog-models/:slug`: the built-in models and their switches. */
export const createOrgCatalogModelAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-catalog-model-admin-routes', auth, database)
    .get(
      '/admin/catalog-models',
      async (): Promise<OrgCatalogModelsResponse> => ({
        items: await listCatalogModels(database),
      }),
    )
    .patch(
      '/admin/catalog-models/:slug',
      ({ params, body, user }) =>
        setCatalogModelEnabled(database, { slug: params.slug, enabled: body.enabled, actorId: user.id }),
      {
        params: t.Object({ slug: t.String({ minLength: 1, maxLength: 200 }) }),
        body: updateOrgCatalogModelBody,
      },
    )
