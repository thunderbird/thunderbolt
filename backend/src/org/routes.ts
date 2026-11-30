/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { Elysia } from 'elysia'
import { createOrgPolicyAdminRoutes } from './policies-routes'

/**
 * The org resources API: the admin routes under `/v1/admin`, each group built on `createAdminRoutes`,
 * and the member read at `/v1/org/resources`. Mounted once, beside the identity admin routes.
 */
export const createOrgRoutes = (auth: Auth, database: typeof DbType) =>
  new Elysia({ name: 'org-routes' }).use(createOrgPolicyAdminRoutes(auth, database))
