/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import { issueAdminApiKey, listAdminApiKeys, revokeAdminApiKey } from './api-keys'
import { passRequiredBody } from './route-helpers'

/**
 * Admin API keys, for automation that reaches the admin server. The public server's `/api-key/*`
 * routes don't see them (`adminApiKeyConfigId`), so these are the only way to change one. Only a
 * caller holding a pass may issue one, so a leaked key can't mint the keys that would outlive its
 * own revocation. Granting a role and creating SCIM credentials need a pass for the same reason.
 */
export const createAdminApiKeyRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('admin-api-key-routes', auth, database)
    .get('/admin/api-keys', async () => ({ items: await listAdminApiKeys(database) }))
    .post(
      '/admin/api-keys',
      async ({ body, user, credential, status }) => {
        if (credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        return issueAdminApiKey(auth, { actorId: user.id, name: body.name })
      },
      // The api-key plugin's default name limit.
      { body: t.Object({ name: t.String({ minLength: 1, maxLength: 32 }) }) },
    )
    .delete(
      '/admin/api-keys/:keyId',
      async ({ params, user, set }) => {
        if (!(await revokeAdminApiKey(database, { actorId: user.id, keyId: params.keyId }))) {
          set.status = 404
          return { code: 'API_KEY_NOT_FOUND' }
        }
        set.status = 204
      },
      { params: t.Object({ keyId: t.String({ maxLength: 255 }) }) },
    )
