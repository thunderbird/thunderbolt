/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { Elysia } from 'elysia'
import { createOrgAgentAdminRoutes } from './agents-routes'
import { createOrgConnectionAdminRoutes } from './connections-routes'
import { createOrgMcpServerAdminRoutes } from './mcp-servers-routes'
import { createOrgModelAdminRoutes } from './models-routes'
import { createOrgPolicyAdminRoutes } from './policies-routes'
import { createOrgSkillAdminRoutes } from './skills-routes'

/**
 * The org resources admin API under `/v1/admin`, each group built on `createAdminRoutes`. Mounted on
 * the admin server, beside the identity admin routes.
 */
export const createOrgAdminRoutes = (auth: Auth, database: typeof DbType) =>
  new Elysia({ name: 'org-admin-routes' })
    .use(createOrgPolicyAdminRoutes(auth, database))
    .use(createOrgConnectionAdminRoutes(auth, database))
    .use(createOrgMcpServerAdminRoutes(auth, database))
    .use(createOrgModelAdminRoutes(auth, database))
    .use(createOrgSkillAdminRoutes(auth, database))
    .use(createOrgAgentAdminRoutes(auth, database))
