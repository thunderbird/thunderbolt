/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import type { Settings } from '@/config/settings'
import { resolveAppName } from '@shared/branding'
import { safeErrorHandler } from '@/middleware/error-handling'
import { Elysia, t } from 'elysia'
import { envSsoProviderId, ssoProviderIdPattern } from '@/identity/sso-connections'
import { authBasePath } from './paths'

const sessionCookieName = 'better-auth.session_token'
const nonceCookieName = 'thunderbolt_desktop_sso_nonce'
const desktopSessionCookieName = 'thunderbolt_desktop_sso_session'
const desktopSessionCookieMaxAgeSeconds = 120
const ssoPathPrefix = `${authBasePath}/sso`

/** Route path for the desktop SSO callback, used for both routing and handoff cookie scoping. */
export const desktopCallbackPath = `${ssoPathPrefix}/desktop-callback`

/** Allowed loopback ports — must match OAUTH_PORTS in src-tauri/src/commands.rs */
const allowedLoopbackPorts = new Set([17421, 17422, 17423])
const clientStateSchema = t.Optional(t.String({ pattern: '^[A-Za-z0-9_-]{43,128}$' }))

/** Whether the incoming request arrived over HTTPS (directly or behind a TLS-terminating proxy). */
const isSecureRequest = (request: Request): boolean =>
  request.url.startsWith('https') || request.headers.get('x-forwarded-proto') === 'https'

/** Build a Set-Cookie header value that expires a cookie immediately. */
const clearCookieHeader = (name: string, path: string, secure: boolean): string =>
  `${name}=; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=0${secure ? '; Secure' : ''}`

/** Parse a Set-Cookie header into its cookie name, raw value, and attribute list. */
const parseSetCookiePair = (rawCookie: string): { name: string; value: string; attrs: string[] } => {
  const [nameValue, ...attrs] = rawCookie.split(';')
  const eqIndex = nameValue.indexOf('=')
  if (eqIndex === -1) {
    return { name: '', value: '', attrs }
  }
  return {
    name: nameValue.slice(0, eqIndex).trim(),
    value: nameValue.slice(eqIndex + 1).trim(),
    attrs,
  }
}

/** Whether a cookie name is Better Auth's session cookie (plain or `__Secure-` prefixed). */
const isSessionCookieName = (name: string): boolean =>
  name === sessionCookieName || name === `__Secure-${sessionCookieName}`

/**
 * Isolate a desktop SSO sign-in's session cookie from the system browser's web session.
 *
 * Better Auth's OIDC callback and SAML ACS always emit `(__Secure-)?better-auth.session_token`
 * on `Path=/`. Leaving that cookie on the browser jar overwrites an active web session (or
 * leaves the desktop's session behind for a later web login), forcing both clients onto one
 * session whose write-once `deviceId` (THU-873) can only bind to one of them.
 *
 * When a Better Auth SSO callback redirects to `/v1/api/auth/sso/desktop-callback`, this
 * rewrites the session `Set-Cookie` into a short-lived, `HttpOnly` handoff cookie scoped to
 * `Path=/v1/api/auth/sso/desktop-callback` so the browser's `better-auth.session_token` is
 * never created or modified. All other `Set-Cookie` headers (such as clearing OAuth state)
 * pass through untouched.
 */
export const isolateDesktopSsoSessionCookie = (
  request: Request,
  response: Response,
  betterAuthUrl: string,
): Response => {
  if (response.status < 300 || response.status >= 400) {
    return response
  }

  const location = response.headers.get('location')
  if (!location) {
    return response
  }

  const expectedCallback = new URL(`${betterAuthUrl.replace(/\/+$/, '')}${desktopCallbackPath}`)
  const target = URL.canParse(location, expectedCallback) ? new URL(location, expectedCallback) : null
  if (!target || target.origin !== expectedCallback.origin || target.pathname !== expectedCallback.pathname) {
    return response
  }

  const parsedCookies = response.headers.getSetCookie().map((raw) => ({ raw, ...parseSetCookiePair(raw) }))
  if (!parsedCookies.some((cookie) => isSessionCookieName(cookie.name))) {
    return response
  }

  const rewrittenCookies = parsedCookies.flatMap(({ raw, name, value, attrs }) => {
    if (!isSessionCookieName(name)) {
      return [raw]
    }
    if (!value) {
      return []
    }
    const hasSecureAttr = attrs.some((attr) => attr.trim().toLowerCase() === 'secure')
    const isSecure = name.startsWith('__Secure-') || hasSecureAttr || isSecureRequest(request)
    const handoffName = isSecure ? `__Secure-${desktopSessionCookieName}` : desktopSessionCookieName
    const secureSuffix = isSecure ? '; Secure' : ''
    return [
      `${handoffName}=${value}; HttpOnly; SameSite=Lax; Path=${desktopCallbackPath}; Max-Age=${desktopSessionCookieMaxAgeSeconds}${secureSuffix}`,
    ]
  })

  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  headers.delete('set-auth-token')
  for (const cookie of rewrittenCookies) {
    headers.append('set-cookie', cookie)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** Sign the browser nonce, callback destination, and app attempt with the backend secret. */
const callbackState = (secret: string, nonce: string, port: number, clientState?: string): string =>
  createHmac('sha256', secret)
    .update(JSON.stringify([nonce, port, clientState ?? null]))
    .digest('base64url')

/** Compare a callback binding without exposing how much of it matched. */
const matchesCallbackState = (received: string, expected: string): boolean => {
  const value = Buffer.from(received)
  const target = Buffer.from(expected)
  return value.length === target.length && timingSafeEqual(value, target)
}

/** Parse a specific cookie value from a raw Cookie header string. */
const parseCookieValue = (cookieHeader: string, name: string): string | undefined => {
  for (const pair of cookieHeader.split(';')) {
    const [key, ...rest] = pair.split('=')
    if (key.trim() === name) {
      return rest.join('=').trim()
    }
  }
  return undefined
}

// The charset is declared because the app name may be any script and the responses send a bare text/html.
const errorHtml = (message: string, appName: string) =>
  `<html><head><meta charset="utf-8"><title>${Bun.escapeHTML(appName)}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#f5f5f5">` +
  `<div style="text-align:center;padding:2rem">` +
  `<h2>Authentication Error</h2>` +
  `<p>${message}</p>` +
  `</div></body></html>`

/**
 * Desktop SSO endpoints for Tauri.
 *
 * Two endpoints work together to bridge the SSO flow from the system browser
 * back to the Tauri app's loopback server:
 *
 * 1. `/desktop-initiate` — The system browser navigates here directly. It calls
 *    Better Auth's `/sign-in/sso` internally and redirects the browser to the IdP,
 *    ensuring state cookies are set in the system browser context.
 *
 * 2. `/desktop-callback` — After SSO completes, Better Auth redirects here.
 *    `isolateDesktopSsoSessionCookie` moves the newly minted session token out
 *    of `better-auth.session_token` into a short-lived, path-scoped handoff
 *    cookie (`thunderbolt_desktop_sso_session`), leaving the browser's web
 *    session untouched. This endpoint reads and clears that handoff cookie and
 *    redirects to the Tauri loopback server with the signed bearer token.
 *
 * Mounted under `/api/auth/sso/` so cookies share the same path as
 * Better Auth's SSO callback endpoints.
 */
export const createSsoDesktopCallbackRoutes = (settings: Settings, fetchFn: typeof fetch = globalThis.fetch) => {
  // Only mount in SSO mode — in consumer mode these endpoints are unused
  // and desktop-initiate would fail with a confusing 502.
  if (settings.authMode === 'consumer') {
    return new Elysia({ prefix: '/api/auth/sso' })
  }

  const errorPage = (message: string) => errorHtml(message, resolveAppName(settings.branding))

  return (
    new Elysia({ prefix: '/api/auth/sso' })
      .onError(safeErrorHandler)

      // Step 1: System browser navigates here → internally calls Better Auth → redirects to IdP
      .get(
        '/desktop-initiate',
        async ({ query, request }) => {
          const port = Number(query.loopback_port)
          if (!allowedLoopbackPorts.has(port)) {
            return new Response(errorPage('Invalid loopback port. Please try signing in again from the app.'), {
              status: 400,
              headers: { 'content-type': 'text/html' },
            })
          }

          const baseUrl = settings.betterAuthUrl
          const nonce = randomBytes(32).toString('base64url')
          const params = new URLSearchParams({
            loopback_port: String(port),
            callback_state: callbackState(settings.betterAuthSecret, nonce, port, query.client_state),
          })
          if (query.client_state) {
            params.set('client_state', query.client_state)
          }
          const callbackURL = `${baseUrl}/v1/api/auth/sso/desktop-callback?${params}`

          // Call Better Auth's SSO sign-in endpoint via HTTP. Uses the configured
          // betterAuthUrl which works behind reverse proxies. A direct internal API call
          // would avoid the network hop but couples tightly to Better Auth internals.
          const ssoResponse = await fetchFn(`${baseUrl}/v1/api/auth/sign-in/sso`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Without errorCallbackURL, Better Auth sends a failed login to its own error page on the API host.
            body: JSON.stringify({
              // Older desktop builds name no provider; they used the env one.
              providerId: query.provider_id ?? envSsoProviderId,
              callbackURL,
              errorCallbackURL: callbackURL,
            }),
          })

          if (!ssoResponse.ok) {
            const text = await ssoResponse.text().catch(() => 'unknown error')
            console.error('SSO initiate failed:', ssoResponse.status, text)
            return new Response(errorPage('Failed to initiate SSO. Please try again.'), {
              status: 502,
              headers: { 'content-type': 'text/html' },
            })
          }

          const data = (await ssoResponse.json()) as { url: string }

          // Build a redirect response that forwards Better Auth's Set-Cookie headers
          // (state/CSRF cookies) so the system browser has them for the callback
          const headers = new Headers({
            location: data.url,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          for (const cookie of ssoResponse.headers.getSetCookie()) {
            headers.append('set-cookie', cookie)
          }
          const secureSuffix = isSecureRequest(request) ? '; Secure' : ''
          headers.append(
            'set-cookie',
            `${nonceCookieName}=${nonce}; HttpOnly; SameSite=Lax; Path=${ssoPathPrefix}; Max-Age=600${secureSuffix}`,
          )

          return new Response(null, { status: 302, headers })
        },
        {
          query: t.Object({
            loopback_port: t.String(),
            client_state: clientStateSchema,
            provider_id: t.Optional(t.String({ pattern: ssoProviderIdPattern })),
          }),
        },
      )

      // Step 2: After SSO completes → read isolated desktop handoff cookie → redirect to loopback with token
      .get(
        '/desktop-callback',
        ({ request, query }) => {
          const port = Number(query.loopback_port)
          if (!allowedLoopbackPorts.has(port)) {
            return new Response(errorPage('Invalid loopback port. Please try signing in again from the app.'), {
              status: 400,
              headers: { 'content-type': 'text/html' },
            })
          }

          const cookieHeader = request.headers.get('cookie') ?? ''

          // Presence alone does not bind the requested port or app nonce. A callback
          // must reproduce the binding generated by this browser's initiation.
          const nonce = parseCookieValue(cookieHeader, nonceCookieName)
          if (
            !nonce ||
            !matchesCallbackState(
              query.callback_state,
              callbackState(settings.betterAuthSecret, nonce, port, query.client_state),
            )
          ) {
            return new Response(errorPage('Invalid request. Please start the sign-in flow from the app.'), {
              status: 403,
              headers: { 'content-type': 'text/html' },
            })
          }

          const isSecure = isSecureRequest(request)
          const hasSecureDesktopCookie =
            parseCookieValue(cookieHeader, `__Secure-${desktopSessionCookieName}`) !== undefined

          // Consume the browser nonce and desktop session handoff cookies before redirecting.
          const redirectToApp = (values: Record<string, string>) => {
            const params = new URLSearchParams(values)
            if (query.client_state) {
              params.set('client_state', query.client_state)
            }
            const headers = new Headers([
              ['location', `http://127.0.0.1:${port}/?${params}`],
              ['cache-control', 'no-store'],
              ['referrer-policy', 'no-referrer'],
            ])
            headers.append('set-cookie', clearCookieHeader(nonceCookieName, ssoPathPrefix, isSecure))
            headers.append('set-cookie', clearCookieHeader(desktopSessionCookieName, desktopCallbackPath, isSecure))
            if (isSecure || hasSecureDesktopCookie) {
              headers.append(
                'set-cookie',
                clearCookieHeader(`__Secure-${desktopSessionCookieName}`, desktopCallbackPath, true),
              )
            }
            return new Response(null, { status: 302, headers })
          }

          // A failed login arrives here too (see errorCallbackURL in desktop-initiate): hand the code to the app.
          if (query.error) {
            return redirectToApp({ error: query.error })
          }

          // HTTPS handoff cookies take precedence over any stale cookie from an earlier HTTP deployment.
          // Deliberately ignores `better-auth.session_token` so an active web session in the same
          // browser can never leak into the desktop app (GH #1526).
          const encodedToken =
            parseCookieValue(cookieHeader, `__Secure-${desktopSessionCookieName}`) ??
            parseCookieValue(cookieHeader, desktopSessionCookieName)
          if (!encodedToken) {
            return new Response(errorPage('Session not found. Please try signing in again from the app.'), {
              status: 401,
              headers: { 'content-type': 'text/html' },
            })
          }

          // The cookie value is already a signed bearer token (rawToken.signature)
          // and may be URL-encoded by the browser. Decode it before forwarding.
          const bearerToken = decodeURIComponent(encodedToken)

          return redirectToApp({ token: bearerToken })
        },
        {
          query: t.Object({
            loopback_port: t.String(),
            callback_state: t.String({ pattern: '^[A-Za-z0-9_-]{43}$' }),
            client_state: clientStateSchema,
            error: t.Optional(t.String()),
          }),
        },
      )
  )
}
