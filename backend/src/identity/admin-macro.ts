/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminApiKeyConfigId } from '@/auth/auth'
import type { Auth } from '@/auth/elysia-plugin'
import { getSettings, isRequestOriginAllowed, type Settings } from '@/config/settings'
import type { db as DbType } from '@/db/client'
import { getActiveSessionOwner } from '@/dal/sessions'
import { getUserById } from '@/dal/users'
import { safeErrorHandler } from '@/middleware/error-handling'
import { Elysia, type ErrorHandler } from 'elysia'
import type { AuthAdapter } from './access'
import { adminErrorHandler } from './admin/route-helpers'
import { verifyAdminPass } from './admin-pass'
import { setAuditApiKey } from './audit/request-context'
import { createAuditBudget, recordFailedAttempt } from './audit/write'
import { adminRole, getMemberAuthorization } from './roles'

/** Denied admin requests recorded per caller per hour; past it, the 403 still goes out. */
export const adminDenialAuditBudget = { max: 10, durationSecs: 60 * 60 }

/**
 * The permission an admin API key carries, on top of its own configuration (`adminApiKeyConfigId`).
 * Only server code can set a key's permissions, and only the admin server's `/admin/api-keys` sets
 * this one.
 */
export const adminApiKeyPermissions = { admin: ['access'] }

type AdminUser = NonNullable<Awaited<ReturnType<typeof getUserById>>>

/** What the caller authenticated with: an admin pass, or an admin API key. */
type AdminCaller = { user: AdminUser; credential: 'pass' | 'api_key' }

type AdminDeps = { adapter: AuthAdapter; database: typeof DbType }

// The scheme is case-insensitive (RFC 9110); the credential is one token.
const bearerPattern = /^Bearer ([^\s]+)$/i

/**
 * The user a pass names, while the session it was minted for is live and still theirs. Signing
 * out, revoking the session, or revoking the device it is bound to deletes the row, which kills
 * the pass.
 */
const resolvePass = async (database: typeof DbType, settings: Settings, pass: string): Promise<AdminCaller | null> => {
  const claims = await verifyAdminPass(pass, settings)
  if (!claims || (await getActiveSessionOwner(database, claims.sessionId)) !== claims.userId) {
    return null
  }
  const user = await getUserById(database, claims.userId)
  return user && { user, credential: 'pass' }
}

/**
 * The owner of an admin API key. Better Auth checks the key (under the admin configuration,
 * enabled, unexpired, with the admin permission) and runs `apiKeyOwnerHasAccess`; nothing but the
 * key reaches it.
 */
const resolveAdminApiKey = async (auth: Auth, database: typeof DbType, key: string): Promise<AdminCaller | null> => {
  const result = await auth.api.verifyApiKey({
    body: { configId: adminApiKeyConfigId, key, permissions: adminApiKeyPermissions },
  })
  if (!result.valid || !result.key) {
    return null
  }
  setAuditApiKey({ id: result.key.id, userId: result.key.referenceId })
  const user = await getUserById(database, result.key.referenceId)
  return user && { user, credential: 'api_key' }
}

/**
 * Who an admin-server request comes from: a pass in `Authorization: Bearer`, or an admin API key
 * in `x-api-key`. Cookies are never read, an app bearer token is not a pass, and a personal API key
 * lacks the admin permission, so all three read as no caller. A request carrying both headers is
 * refused rather than guessed at.
 */
const resolveAdminCaller = async (
  auth: Auth,
  database: typeof DbType,
  settings: Settings,
  headers: Headers,
): Promise<AdminCaller | null> => {
  const authorization = headers.get('authorization')
  const apiKey = headers.get('x-api-key')
  if (authorization !== null && apiKey !== null) {
    return null
  }
  if (apiKey !== null) {
    return resolveAdminApiKey(auth, database, apiKey)
  }
  const pass = authorization?.match(bearerPattern)?.[1]
  return pass ? resolvePass(database, settings, pass) : null
}

type AdminDecision = 'admin' | 'no_access' | 'not_admin'

/**
 * Whether `user` is an admin of the current org right now. A member without access (blocked,
 * deprovisioned, no live source) reads as `no_access`, as `getSession` signs them out. A refusal of
 * anyone else writes an `admin.access_denied` event, within `mayRecordDenial`'s budget. Anonymous
 * callers write none: they are not members, and each anonymous sign-in is a new user.
 */
export const decideAdmin = async (
  deps: AdminDeps,
  mayRecordDenial: (key: string) => Promise<boolean>,
  user: { id: string; isAnonymous?: boolean | null },
  request: Request,
): Promise<AdminDecision> => {
  if (user.isAnonymous) {
    return 'not_admin'
  }
  const { access, roles } = await getMemberAuthorization(deps, user.id)
  if (!access.allowed) {
    return 'no_access'
  }
  if (roles.has(adminRole)) {
    return 'admin'
  }
  if (await mayRecordDenial(`user:${user.id}`)) {
    await recordFailedAttempt(deps.database, {
      action: 'admin.access_denied',
      outcome: 'denied',
      reason: 'ADMIN_REQUIRED',
      actor: { type: 'user', id: user.id },
      metadata: { method: request.method, path: new URL(request.url).pathname },
    })
  }
  return 'not_admin'
}

/** The answer to a caller who isn't an admin right now, or null for one who is. */
export const adminRefusal = (decision: AdminDecision) => {
  if (decision === 'no_access') {
    return { status: 401, body: { code: 'UNAUTHENTICATED' } } as const
  }
  return decision === 'not_admin' ? ({ status: 403, body: { code: 'ADMIN_REQUIRED' } } as const) : null
}

/** The budget shared by every `admin.access_denied` writer: the admin server's routes and the pass mint. */
export const createAdminDenialBudget = (database: typeof DbType) =>
  createAuditBudget(database, 'audit-admin-denied', adminDenialAuditBudget)

/**
 * Elysia macro for the admin server's routes: `{ admin: true }` re-checks, on every request, that
 * the caller holds a pass or an admin API key (`resolveAdminCaller`) and is an admin of the current
 * org (`decideAdmin`). A browser on an origin we don't serve is refused first.
 */
export const createAdminMacro = (auth: Auth, database: typeof DbType) => {
  const mayRecordDenial = createAdminDenialBudget(database)
  return new Elysia({ name: 'admin-macro' }).macro({
    admin: {
      async resolve({ status, request }) {
        const settings = getSettings()
        if (!isRequestOriginAllowed(request, settings)) {
          return status(403, { code: 'ORIGIN_NOT_ALLOWED' })
        }
        const caller = await resolveAdminCaller(auth, database, settings, request.headers)
        if (!caller) {
          return status(401, { code: 'UNAUTHENTICATED' })
        }

        const { adapter } = await auth.$context
        const refusal = adminRefusal(await decideAdmin({ adapter, database }, mayRecordDenial, caller.user, request))
        if (refusal) {
          return status(refusal.status, refusal.body)
        }

        return { user: caller.user, credential: caller.credential }
      },
    },
  })
}

/**
 * The base every admin route group builds on: each route registered on it requires admin, with
 * no per-route opt-in to forget, and admin service errors map to their responses. `onError` runs
 * before every other error handler, for a group whose bodies must never be answered or logged (keys).
 */
export const createAdminRoutes = (name: string, auth: Auth, database: typeof DbType, onError?: ErrorHandler) =>
  new Elysia({ name })
    .onError(onError ?? (() => undefined))
    .onError(adminErrorHandler)
    .onError(safeErrorHandler)
    .use(createAdminMacro(auth, database))
    .guard({ admin: true })
