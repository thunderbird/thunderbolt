/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminPageSize } from '@shared/admin-api'
import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { resolveEmailLocale } from '@/emails/i18n'
import { t } from 'elysia'
import { createAdminRoutes } from '../admin-macro'
import { pageQuery } from './pagination'
import { timestampCursor } from './route-helpers'
import { approveWaitlistRequest, listWaitlistRequests, removeWaitlistRequest } from './waitlist'

/** The waitlist: pending requests, and approving or removing one. */
export const createWaitlistAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('waitlist-admin-routes', auth, database)
    .get(
      '/admin/waitlist',
      ({ query }) =>
        listWaitlistRequests(database, {
          q: query.q,
          after: timestampCursor(query.cursor),
          limit: query.limit ?? adminPageSize,
        }),
      { query: t.Object({ ...pageQuery, q: t.Optional(t.String({ minLength: 1, maxLength: 200 })) }) },
    )
    .post(
      '/admin/waitlist/:requestId/approve',
      ({ params, user, request }) =>
        approveWaitlistRequest(database, auth, {
          id: params.requestId,
          actorId: user.id,
          // The email goes out in the approving admin's language.
          locale: resolveEmailLocale(request.headers.get('X-App-Language')),
        }),
      { params: t.Object({ requestId: t.String({ maxLength: 255 }) }) },
    )
    .delete(
      '/admin/waitlist/:requestId',
      async ({ params, user, set }) => {
        await removeWaitlistRequest(database, { id: params.requestId, actorId: user.id })
        set.status = 204
      },
      { params: t.Object({ requestId: t.String({ maxLength: 255 }) }) },
    )
