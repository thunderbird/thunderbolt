/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminPageSize } from '@shared/admin-api'
import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import {
  addLocalGroupMember,
  createLocalGroup,
  deleteLocalGroup,
  getGroup,
  listGroupMembers,
  listGroups,
  listScimGroups,
  removeLocalGroupMember,
  updateLocalGroup,
} from './groups'
import { pageQuery } from './pagination'
import { cursorParts } from './route-helpers'

const id = t.String({ maxLength: 255 })
const groupParams = t.Object({ groupId: id })
const groupName = t.String({ minLength: 1, maxLength: 100 })
const groupDescription = t.String({ maxLength: 500 })

/**
 * The org's groups and their members: its own, which are edited here, and those synced from an IdP,
 * which are read-only (a change to one is a 409 `GROUP_MANAGED_BY_IDP`). Also each connection's
 * SCIM groups, for its own panel.
 */
export const createGroupAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('group-admin-routes', auth, database)
    .get(
      '/admin/groups',
      ({ query }) =>
        listGroups(database, {
          q: query.q,
          after: cursorParts(query.cursor, 2) as [string, string] | undefined,
          limit: query.limit ?? adminPageSize,
          source: query.source,
        }),
      {
        query: t.Object({
          ...pageQuery,
          q: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
          source: t.Optional(t.Union([t.Literal('local'), t.Literal('scim')])),
        }),
      },
    )
    .post(
      '/admin/groups',
      async ({ body, user }) => {
        const group = await createLocalGroup(database, { ...body, actorId: user.id })
        return getGroup(database, group.id)
      },
      { body: t.Object({ name: groupName, description: t.Optional(groupDescription) }) },
    )
    .get('/admin/groups/:groupId', ({ params }) => getGroup(database, params.groupId), {
      params: groupParams,
    })
    .patch(
      '/admin/groups/:groupId',
      async ({ params, body, user }) => {
        await updateLocalGroup(database, { groupId: params.groupId, ...body, actorId: user.id })
        return getGroup(database, params.groupId)
      },
      {
        params: groupParams,
        body: t.Object({ name: t.Optional(groupName), description: t.Optional(groupDescription) }),
      },
    )
    .delete(
      '/admin/groups/:groupId',
      async ({ params, user, set }) => {
        await deleteLocalGroup(database, { groupId: params.groupId, actorId: user.id })
        set.status = 204
      },
      { params: groupParams },
    )
    .get(
      '/admin/groups/:groupId/members',
      ({ params, query }) => {
        const [after] = cursorParts(query.cursor, 1) ?? []
        return listGroupMembers(database, {
          groupId: params.groupId,
          after,
          limit: query.limit ?? adminPageSize,
        })
      },
      { params: groupParams, query: t.Object(pageQuery) },
    )
    .post(
      '/admin/groups/:groupId/members',
      async ({ params, body, user, set }) => {
        await addLocalGroupMember(database, { groupId: params.groupId, userId: body.userId, actorId: user.id })
        set.status = 204
      },
      { params: groupParams, body: t.Object({ userId: id }) },
    )
    .delete(
      '/admin/groups/:groupId/members/:userId',
      async ({ params, user, set }) => {
        await removeLocalGroupMember(database, { groupId: params.groupId, userId: params.userId, actorId: user.id })
        set.status = 204
      },
      { params: t.Object({ groupId: id, userId: id }) },
    )
    .get(
      '/admin/connections/:connectionId/scim-groups',
      ({ params, query }) =>
        listScimGroups(database, {
          identityConnectionId: params.connectionId,
          after: cursorParts(query.cursor, 2) as [string, string] | undefined,
          limit: query.limit ?? adminPageSize,
        }),
      { params: t.Object({ connectionId: id }), query: t.Object(pageQuery) },
    )
