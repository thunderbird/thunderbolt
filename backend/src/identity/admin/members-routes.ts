/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminPageSize } from '@shared/admin-api'
import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import { purgeMember } from '../purge'
import {
  blockMember,
  breakGlassWarning,
  detachMemberLink,
  getBreakGlassStatus,
  getMember,
  grantMemberRole,
  listMembers,
  revokeMemberRole,
  unblockMember,
  updateMemberProfile,
} from './members'
import { pageQuery } from './pagination'
import { assignableRoleSchema, auditRefusals, cursorParts, passRequiredBody } from './route-helpers'

const userParams = t.Object({ userId: t.String({ maxLength: 255 }) })

/** The editable profile fields; each is optional, and an email edit needs an admin pass. */
export const updateMemberBody = t.Object({
  name: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
  email: t.Optional(t.String({ format: 'email', maxLength: 320 })),
})

/** Members: who they are, where they came from, what the IdP manages; block, roles, profile, IdP links and purge. */
export const createMemberAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('member-admin-routes', auth, database)
    .get(
      '/admin/members',
      async ({ query }) => {
        const [after] = cursorParts(query.cursor, 1) ?? []
        return listMembers(database, { q: query.q, role: query.role, after, limit: query.limit ?? adminPageSize })
      },
      {
        query: t.Object({
          ...pageQuery,
          q: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          role: t.Optional(t.Literal('admin')),
        }),
      },
    )
    .get('/admin/members/:userId', ({ params }) => getMember(database, params.userId), {
      params: userParams,
    })
    .patch(
      '/admin/members/:userId',
      async ({ params, body, user, credential, status }) => {
        // Pointing a member's email at a mailbox the caller controls would outlive the key's revocation.
        if (body.email !== undefined && credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        await auditRefusals(
          database,
          { action: 'member.updated', actorId: user.id, target: { type: 'user', id: params.userId } },
          () =>
            updateMemberProfile(database, {
              userId: params.userId,
              name: body.name,
              email: body.email,
              actorId: user.id,
            }),
        )
        return getMember(database, params.userId)
      },
      { params: userParams, body: updateMemberBody },
    )
    .post(
      '/admin/members/:userId/block',
      async ({ params, body, user }) => {
        await auditRefusals(
          database,
          { action: 'member.blocked', actorId: user.id, target: { type: 'user', id: params.userId } },
          () => blockMember(database, { userId: params.userId, actorId: user.id, reason: body?.reason }),
        )
        return { ...(await getMember(database, params.userId)), ...(await breakGlassWarning(database)) }
      },
      {
        params: userParams,
        body: t.Optional(t.Object({ reason: t.Optional(t.String({ maxLength: 500 })) })),
      },
    )
    .post(
      '/admin/members/:userId/unblock',
      async ({ params, user }) => {
        await unblockMember(database, { userId: params.userId, actorId: user.id })
        return getMember(database, params.userId)
      },
      { params: userParams },
    )
    .post(
      '/admin/members/:userId/roles',
      async ({ params, body, user, credential, status }) => {
        if (credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        await grantMemberRole(database, { userId: params.userId, role: body.role, actorId: user.id })
        return getMember(database, params.userId)
      },
      { params: userParams, body: t.Object({ role: assignableRoleSchema }) },
    )
    .delete(
      '/admin/members/:userId/roles/:role',
      async ({ params, user }) => {
        await auditRefusals(
          database,
          { action: 'member.role_revoked', actorId: user.id, target: { type: 'user', id: params.userId } },
          () => revokeMemberRole(database, { userId: params.userId, role: params.role, actorId: user.id }),
        )
        return { ...(await getMember(database, params.userId)), ...(await breakGlassWarning(database)) }
      },
      { params: t.Object({ userId: t.String({ maxLength: 255 }), role: assignableRoleSchema }) },
    )
    .post(
      '/admin/members/:userId/connections/:connectionId/detach',
      async ({ params, user }) => {
        await auditRefusals(
          database,
          { action: 'link.detached', actorId: user.id, target: { type: 'user', id: params.userId } },
          () =>
            detachMemberLink(database, {
              userId: params.userId,
              identityConnectionId: params.connectionId,
              actorId: user.id,
            }),
        )
        return getMember(database, params.userId)
      },
      { params: t.Object({ userId: t.String({ maxLength: 255 }), connectionId: t.String({ maxLength: 255 }) }) },
    )
    .delete(
      '/admin/members/:userId',
      // The purge holds the admin-set lock and refuses the last admin, as a block does. It can remove a member who still
      // has access, which a key could not undo, so it needs a pass.
      async ({ params, user, credential, status }) => {
        if (credential !== 'pass') {
          return status(403, passRequiredBody)
        }
        await auditRefusals(
          database,
          { action: 'member.purged', actorId: user.id, target: { type: 'user', id: params.userId } },
          () => purgeMember(database, { userId: params.userId, actorId: user.id }),
        )
        return breakGlassWarning(database)
      },
      { params: userParams },
    )
    .get('/admin/break-glass', () => getBreakGlassStatus(database))
