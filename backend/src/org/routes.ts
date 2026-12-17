/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { Elysia } from 'elysia'
import type { BrandingDeps } from '@/branding/start'
import { createOrgBrandingAdminRoutes } from './branding-routes'
import { createOrgAgentAdminRoutes } from './agents-routes'
import { createOrgConnectionAdminRoutes } from './connections-routes'
import { createOrgDeploymentAgentAdminRoutes } from './deployment-agents-routes'
import { createOrgMcpServerAdminRoutes } from './mcp-servers-routes'
import { createOrgModelAdminRoutes } from './models-routes'
import { createOrgPolicyAdminRoutes } from './policies-routes'
import { createOrgSkillAdminRoutes } from './skills-routes'
import type { OrgUpstreamDeps } from './upstream'

/**
 * The org resources admin API under `/v1/admin`, each group built on `createAdminRoutes`. Mounted on
 * the admin server, beside the identity admin routes. `branding` reloads and downloads after a branding
 * save; `deps` reach the upstream calls (connection tests, the model catalog and model tests).
 */
export const createOrgAdminRoutes = (
  auth: Auth,
  database: typeof DbType,
  branding: BrandingDeps,
  deps: OrgUpstreamDeps = {},
) =>
  new Elysia({ name: 'org-admin-routes' })
    .use(createOrgPolicyAdminRoutes(auth, database))
    .use(createOrgBrandingAdminRoutes(auth, database, branding))
    .use(createOrgConnectionAdminRoutes(auth, database, deps))
    .use(createOrgMcpServerAdminRoutes(auth, database, deps))
    .use(createOrgModelAdminRoutes(auth, database, deps))
    .use(createOrgSkillAdminRoutes(auth, database))
    .use(createOrgAgentAdminRoutes(auth, database))
    .use(createOrgDeploymentAgentAdminRoutes(auth, database))
