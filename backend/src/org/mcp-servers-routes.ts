/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import { orgMcpServerTypes } from '@shared/org-connections'
import { t } from 'elysia'
import {
  createOrgMcpServer,
  deleteOrgMcpServer,
  listOrgMcpServers,
  testOrgMcpServer,
  updateOrgMcpServer,
} from './mcp-servers'
import { sanitizeOrgSecretRequestError } from './secrets'
import type { OrgUpstreamDeps } from './upstream'

const id = t.String({ maxLength: 255 })
const name = t.String({ minLength: 1, maxLength: 100 })
const url = t.String({ minLength: 1, maxLength: 2048 })
const token = t.String({ minLength: 1, maxLength: 4096 })
const type = t.Union(orgMcpServerTypes.map((value) => t.Literal(value)))

export const createOrgMcpServerBody = t.Object(
  { name, type, url, token: t.Optional(token) },
  { additionalProperties: false },
)

export const updateOrgMcpServerBody = t.Object(
  {
    name: t.Optional(name),
    type: t.Optional(type),
    url: t.Optional(url),
    expectedUrl: t.Optional(url),
    token: t.Optional(t.Union([token, t.Null()])),
    enabled: t.Optional(t.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
)

export const testOrgMcpServerBody = t.Object(
  { type, url, token: t.Optional(token), serverId: t.Optional(id) },
  { additionalProperties: false },
)

/**
 * The admin routes for org MCP servers: list, create, edit, remove and test. Bodies carry keys, so a
 * body that fails validation is answered and logged without its content.
 */
export const createOrgMcpServerAdminRoutes = (auth: Auth, database: typeof DbType, deps: OrgUpstreamDeps = {}) =>
  createAdminRoutes('org-mcp-server-admin-routes', auth, database, sanitizeOrgSecretRequestError)
    .get('/admin/org-mcp-servers', async () => ({ items: await listOrgMcpServers(database) }))
    .post(
      '/admin/org-mcp-servers',
      ({ body, user }) => createOrgMcpServer(database, { ...body, actorId: user.id }, deps),
      {
        body: createOrgMcpServerBody,
      },
    )
    .post('/admin/org-mcp-servers/test', ({ body }) => testOrgMcpServer(database, body, deps), {
      body: testOrgMcpServerBody,
    })
    .patch(
      '/admin/org-mcp-servers/:id',
      ({ params, body, user }) => updateOrgMcpServer(database, { id: params.id, ...body, actorId: user.id }, deps),
      { params: t.Object({ id }), body: updateOrgMcpServerBody },
    )
    .delete(
      '/admin/org-mcp-servers/:id',
      async ({ params, user, set }) => {
        await deleteOrgMcpServer(database, { id: params.id, actorId: user.id })
        set.status = 204
      },
      { params: t.Object({ id }) },
    )
