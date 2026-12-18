/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import type { Settings } from '@/config/settings'
import { currentBranding } from '@/branding/current'
import { resolveAppName } from '@shared/branding'
import { safeErrorHandler } from '@/middleware/error-handling'
import { Elysia, t } from 'elysia'
import { envSsoProviderId, ssoProviderIdPattern } from '@/identity/sso-connections'

const sessionCookieName = 'better-auth.session_token'
const nonceCookieName = 'thunderbolt_desktop_sso_nonce'

/** Allowed loopback ports — must match OAUTH_PORTS in src-tauri/src/commands.rs */
const allowedLoopbackPorts = new Set([17421, 17422, 17423])
const clientStateSchema = t.Optional(t.String({ pattern: '^[A-Za-z0-9_-]{43,128}$' }))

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
 *    Reads the session cookie (already a signed bearer token) and redirects
 *    to the Tauri loopback server with the token as a query parameter.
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

  const errorPage = (message: string) => errorHtml(message, resolveAppName(currentBranding()))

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
          const isSecure = request.url.startsWith('https') || request.headers.get('x-forwarded-proto') === 'https'
          const secureSuffix = isSecure ? '; Secure' : ''
          headers.append(
            'set-cookie',
            `${nonceCookieName}=${nonce}; HttpOnly; SameSite=Lax; Path=/v1/api/auth/sso; Max-Age=600${secureSuffix}`,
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

      // Step 2: After SSO completes → read session cookie → redirect to loopback with token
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

          // Consume the browser nonce cookie before redirecting.
          const redirectToApp = (values: Record<string, string>) => {
            const params = new URLSearchParams(values)
            if (query.client_state) {
              params.set('client_state', query.client_state)
            }
            return new Response(null, {
              status: 302,
              headers: [
                ['location', `http://127.0.0.1:${port}/?${params}`],
                ['set-cookie', `${nonceCookieName}=; HttpOnly; SameSite=Lax; Path=/v1/api/auth/sso; Max-Age=0`],
                ['cache-control', 'no-store'],
                ['referrer-policy', 'no-referrer'],
              ],
            })
          }

          // A failed login arrives here too (see errorCallbackURL in desktop-initiate): hand the code to the app.
          if (query.error) {
            return redirectToApp({ error: query.error })
          }

          // HTTPS sessions take precedence over any stale cookie from an earlier HTTP deployment.
          const encodedToken =
            parseCookieValue(cookieHeader, `__Secure-${sessionCookieName}`) ??
            parseCookieValue(cookieHeader, sessionCookieName)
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
