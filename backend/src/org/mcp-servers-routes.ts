/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'

/** The admin routes for org MCP servers; none until the Connections screen lands. */
export const createOrgMcpServerAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-mcp-server-admin-routes', auth, database)
