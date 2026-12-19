/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings, isRequestOriginAllowed } from '@/config/settings'
import type { db as DbType } from '@/db/client'
import { getDeviceById } from '@/dal/devices'
import { sessionRejectedCode } from '@shared/session-rejected'
import { setAuditApiKey } from '@/identity/audit/request-context'
import { createSharedLock, isPostgres } from '@/identity/scim/concurrency'
import { createScimRequestHandler, isScimPath } from '@/identity/scim/request'
import { extractClientIp } from '@/utils/request'
import { APIError } from 'better-auth'
import { Elysia, type AnyElysia } from 'elysia'
import { type Auth, createAuth } from './auth'
import { authBasePath, getSessionPath, passkeyVerifyPaths } from './paths'
import { isolateDesktopSsoSessionCookie } from './sso-desktop-callback'

/**
 * Resolve a session while translating credential rejection into an unauthenticated result, and
 * record for audit the API key the session came from, if any.
 *
 * Exported because a route that calls `auth.api.getSession` directly does not
 * get this: Better Auth *throws* an `APIError` for a rejected credential — a
 * stray `x-api-key` trips its before-hook — and an unhandled throw reaches the
 * error handler as a 500 rather than the 401 it is. Any route resolving its own
 * session should come through here.
 *
 * With `x-api-key` present, the api-key plugin answers with a session whose id is the key's id,
 * so the audit events the key's owner causes in this request carry `metadata.apiKeyId`.
 */
export const resolveAuthSession = async (auth: Auth, headers: Headers) => {
  const session = await getSessionOrNull(auth, headers)
  if (session && headers.has('x-api-key')) {
    setAuditApiKey({ id: session.session.id, userId: session.user.id })
  }
  return session
}

const getSessionOrNull = async (auth: Auth, headers: Headers) => {
  try {
    return await auth.api.getSession({ headers })
  } catch (error) {
    if (error instanceof APIError && (error.statusCode === 401 || error.statusCode === 403)) {
      return null
    }

    throw error
  }
}

/**
 * Reusable auth macro plugin. Use with `{ auth: true }` on routes
 * to require authentication and get typed `user`/`session` on context.
 */
export const createAuthMacro = (auth: Auth) => {
  const settings = getSettings()
  return new Elysia({ name: 'auth-macro' }).macro({
    auth: {
      async resolve({ status, request }) {
        // In SSO builds the session is a `SameSite=Lax` cookie, which a browser attaches to
        // form posts and `text/plain` fetches from any same-site origin (a Mini App on a
        // sibling subdomain). Neither is preflighted, so CORS never refuses them; this does.
        // A request without `Origin` (the CLI, server-to-server callers) passes as before.
        if (!isRequestOriginAllowed(request, settings)) {
          return status(403, { code: 'ORIGIN_NOT_ALLOWED' })
        }

        const session = await resolveAuthSession(auth, request.headers)

        if (!session?.user) {
          // The code tells the client this 401 is ours, not an upstream provider's
          // relayed through the proxy, so it can treat the session as gone.
          return status(401, { code: sessionRejectedCode })
        }

        return {
          user: session.user,
          session: session.session,
        }
      },
    },
  })
}

// Better Auth adds the `__Secure-` prefix whenever cookies are secure (HTTPS or
// production), so both spellings must match.
const sessionCookiePattern = /^(__Secure-)?better-auth\.session_token=/

/**
 * Older web builds send cookies on passkey ceremonies (before the challenge
 * header, the WebAuthn challenge rode one), so any old Better Auth session
 * cookie the browser still holds comes along. The bearer
 * plugin appends its own session cookie after it, Better Auth reads the first
 * one, and a valid bearer request 401s. A Better Auth hook can't fix this (the
 * bearer plugin reads the original headers), so the stale cookie is stripped
 * here. Only on bearer requests, so cookie-based flows like SSO are untouched.
 */
export const stripStaleSessionCookie = (request: Request): Request => {
  const authorization = request.headers.get('authorization')
  const cookie = request.headers.get('cookie')
  if (!cookie || !authorization?.toLowerCase().startsWith('bearer ')) {
    return request
  }
  const parts = cookie.split(';').map((part) => part.trim())
  if (!parts.some((part) => sessionCookiePattern.test(part))) {
    return request
  }
  const filtered = parts.filter((part) => part && !sessionCookiePattern.test(part)).join('; ')
  const headers = new Headers(request.headers)
  if (filtered) {
    headers.set('cookie', filtered)
  } else {
    headers.delete('cookie')
  }
  return new Request(request, { headers })
}

export const passkeyChallengeHeader = 'X-Passkey-Challenge'

// The passkey plugin's challenge cookie, `__Secure-` prefixed on HTTPS like the session cookie.
const passkeyChallengeCookiePattern = /^(__Secure-)?better-auth\.better-auth-passkey=[^;,\s]+$/

const challengeIssuingPaths = ['/passkey/generate-register-options', '/passkey/generate-authenticate-options']

/**
 * The WebAuthn challenge rides a signed cookie, which the Apple apps' webview
 * never stores: `tauri://localhost` makes every API call cross-site. So the
 * challenge-issuing responses also carry the cookie in a header, for the client
 * to send back on the verify call.
 */
export const exposePasskeyChallenge = (pathname: string, response: Response): Response => {
  if (!challengeIssuingPaths.some((path) => pathname.endsWith(path))) {
    return response
  }
  const cookie = response.headers
    .getSetCookie()
    .map((setCookie) => setCookie.split(';')[0].trim())
    .find((pair) => passkeyChallengeCookiePattern.test(pair))
  if (!cookie) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.set(passkeyChallengeHeader, cookie)
  // The response's own list wins over the CORS defaults, so merge rather than overwrite.
  const exposed = headers.get('access-control-expose-headers')
  headers.set(
    'access-control-expose-headers',
    exposed ? `${exposed}, ${passkeyChallengeHeader}` : passkeyChallengeHeader,
  )
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/**
 * On the verify calls, turn a relayed challenge header back into the cookie
 * Better Auth reads. Only the challenge cookie is accepted, so the header can't
 * smuggle in any other.
 */
export const restorePasskeyChallenge = (pathname: string, request: Request): Request => {
  if (!passkeyVerifyPaths.some((path) => pathname.endsWith(path))) {
    return request
  }
  const challenge = request.headers.get(passkeyChallengeHeader)
  if (!challenge || !passkeyChallengeCookiePattern.test(challenge)) {
    return request
  }
  const headers = new Headers(request.headers)
  const cookie = headers.get('cookie')
  headers.set('cookie', cookie ? `${cookie}; ${challenge}` : challenge)
  headers.delete(passkeyChallengeHeader)
  return new Request(request, { headers })
}

/**
 * True for a session check from a revoked device. Revocation deletes the device's
 * sessions, so its check would otherwise read as a plain expiry and the device would
 * keep its data behind a sign-in prompt; answering this way lets it wipe itself the
 * next time it starts online.
 */
const isRevokedDeviceSessionCheck = async (database: typeof DbType, request: Request): Promise<boolean> => {
  const deviceId = request.headers.get('x-device-id')?.trim()
  if (!deviceId || !new URL(request.url).pathname.endsWith(`${authBasePath}${getSessionPath}`)) {
    return false
  }
  const device = await getDeviceById(database, deviceId)
  return device?.revokedAt != null
}

/** Create a Better Auth plugin for Elysia with the provided database. */
export const createBetterAuthPlugin = (database: typeof DbType, ipRateLimit?: AnyElysia) => {
  const auth = createAuth(database)
  const settings = getSettings()
  const handleScim = createScimRequestHandler({
    handler: auth.handler,
    database,
    rateLimit: { enabled: settings.rateLimitEnabled },
    // PGlite runs in one process, where the in-process lock already covers every write.
    sharedLock: isPostgres(database) ? createSharedLock(database) : undefined,
  })

  const plugin = new Elysia({ name: 'better-auth' })
  if (ipRateLimit) {
    plugin.use(ipRateLimit)
  }
  // Use .all() instead of .mount() — Elysia's mount() short-circuits the
  // request pipeline before onBeforeHandle, silently bypassing rate limiting.
  // Mounted at Better Auth's basePath (under the app's /v1 prefix), not '/*': Better Auth
  // routes on whatever follows the first /api/auth, so a catch-all would let a lookalike
  // path like /v1/x/v1/api/auth/sign-in/anonymous reach it and skip the path-keyed limits.
  plugin.all(
    '/api/auth/*',
    async ({ request, status, server }) => {
      const { pathname } = new URL(request.url)
      if (isScimPath(pathname)) {
        const socketIp = server?.requestIP(request)?.address || 'unknown'
        return handleScim(request, extractClientIp(request.headers, socketIp, settings.trustedProxy))
      }
      if (await isRevokedDeviceSessionCheck(database, request)) {
        return status(403, { code: 'DEVICE_DISCONNECTED' })
      }
      if (pathname.includes('/passkey/')) {
        return exposePasskeyChallenge(
          pathname,
          await auth.handler(stripStaleSessionCookie(restorePasskeyChallenge(pathname, request))),
        )
      }
      const response = await auth.handler(request)
      if (pathname.startsWith(`${authBasePath}/sso/`)) {
        return isolateDesktopSsoSessionCookie(request, response, settings.betterAuthUrl)
      }
      return response
    },
    { parse: 'none' },
  )

  return { plugin, auth }
}

export type { Auth }
