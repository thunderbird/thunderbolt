/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type Auth, resolveAuthSession } from '@/auth/elysia-plugin'
import { isRequestOriginAllowed, type Settings } from '@/config/settings'
import { isCliGrantSession } from '@/dal/sessions'
import type { db as DbType } from '@/db/client'
import { safeErrorHandler } from '@/middleware/error-handling'
import { createRateLimitConsumer, type RateLimitConsumer } from '@/middleware/rate-limit'
import { Elysia } from 'elysia'
import { adminRefusal, createAdminDenialBudget, decideAdmin } from './admin-macro'
import { signAdminPass } from './admin-pass'

/**
 * `POST /admin-pass`, on the public server: trade the caller's app session (cookie or bearer) for
 * an admin pass, the credential the admin server takes. Mounted only when `ADMIN_API_URL` is set.
 *
 * A POST from a browser on an origin we don't serve is refused, even though CORS would hide the
 * reply from that page, and the pass travels only in the body, never in a cookie. API keys are
 * refused, and so are CLI device grants: automation reaches the admin server with an admin API key
 * instead. A refusal of a signed-in member writes `admin.access_denied` like the admin server does,
 * within the same budget.
 */
export const createAdminPassRoutes = ({
  auth,
  database,
  settings,
  rateLimit = createRateLimitConsumer(database, { enabled: settings.rateLimitEnabled }, 'admin-pass'),
}: {
  auth: Auth
  database: typeof DbType
  settings: Settings
  /** Keyed on the caller: `user:<id>`. */
  rateLimit?: RateLimitConsumer | null
}) => {
  const mayRecordDenial = createAdminDenialBudget(database)
  return new Elysia({ name: 'admin-pass-routes' })
    .onError(safeErrorHandler)
    .post('/admin-pass', async ({ request, set, status }) => {
      if (!isRequestOriginAllowed(request, settings)) {
        return status(403, { code: 'ORIGIN_NOT_ALLOWED' })
      }
      if (request.headers.has('x-api-key')) {
        return status(403, { code: 'API_KEY_NOT_ALLOWED' })
      }
      const session = await resolveAuthSession(auth, request.headers)
      if (!session?.user) {
        return status(401, { code: 'UNAUTHENTICATED' })
      }
      // A CLI device grant is a delegated, non-interactive credential; the admin screens are a browser's.
      if (isCliGrantSession(session.session.deviceId)) {
        return status(403, { code: 'INTERACTIVE_SESSION_REQUIRED' })
      }
      const limited = await rateLimit?.(`user:${session.user.id}`, set)
      if (limited) {
        return limited
      }

      const { adapter } = await auth.$context
      const refusal = adminRefusal(await decideAdmin({ adapter, database }, mayRecordDenial, session.user, request))
      if (refusal) {
        return status(refusal.status, refusal.body)
      }

      set.headers['cache-control'] = 'no-store'
      return signAdminPass({ userId: session.user.id, sessionId: session.session.id }, settings)
    })
}
