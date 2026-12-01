/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { Elysia } from 'elysia'
import { createOrgAgentAdminRoutes } from './agents-routes'
import { createOrgCatalogModelAdminRoutes } from './catalog-models-routes'
import { createOrgConnectionAdminRoutes } from './connections-routes'
import { createOrgDeploymentAgentAdminRoutes } from './deployment-agents-routes'
import { createOrgMcpServerAdminRoutes } from './mcp-servers-routes'
import { createOrgMemberRoutes } from './member-routes'
import { createOrgModelAdminRoutes } from './models-routes'
import { createOrgPolicyAdminRoutes } from './policies-routes'
import { createOrgSkillAdminRoutes } from './skills-routes'
import type { OrgUpstreamDeps } from './upstream'

/**
 * The org resources API: the admin routes under `/v1/admin`, each group built on `createAdminRoutes`,
 * and the member read at `/v1/org/resources`. Mounted once, beside the identity admin routes.
 * `deps` reach the upstream calls (connection tests, the model catalog and model tests).
 */
export const createOrgRoutes = (auth: Auth, database: typeof DbType, deps: OrgUpstreamDeps = {}) =>
  new Elysia({ name: 'org-routes' })
    .use(createOrgPolicyAdminRoutes(auth, database))
    .use(createOrgConnectionAdminRoutes(auth, database, deps))
    .use(createOrgMcpServerAdminRoutes(auth, database, deps))
    .use(createOrgModelAdminRoutes(auth, database, deps))
    .use(createOrgCatalogModelAdminRoutes(auth, database))
    .use(createOrgSkillAdminRoutes(auth, database))
    .use(createOrgAgentAdminRoutes(auth, database))
    .use(createOrgDeploymentAgentAdminRoutes(auth, database))
    .use(createOrgMemberRoutes(auth, database))
