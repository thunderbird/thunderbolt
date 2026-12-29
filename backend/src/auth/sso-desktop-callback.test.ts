/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createHmac } from 'crypto'
import { Elysia } from 'elysia'
import type { Settings } from '@/config/settings'
import {
  createSsoDesktopCallbackRoutes,
  desktopCallbackPath,
  isolateDesktopSsoSessionCookie,
} from './sso-desktop-callback'

const ssoSettings = {
  authMode: 'oidc',
  betterAuthUrl: 'http://localhost:8000',
  betterAuthSecret: 'desktop-sso-test-secret',
} as Settings
const clientState = 'a'.repeat(43)
const nonceCookieName = 'thunderbolt_desktop_sso_nonce'
const desktopSessionCookieName = 'thunderbolt_desktop_sso_session'
const sessionCookie = `${desktopSessionCookieName}=rawtoken.sig%3D%3D`
const secureSessionCookie = `__Secure-${desktopSessionCookieName}=securetoken.sig%3D%3D`
const webSessionCookie = 'better-auth.session_token=webtoken.sig%3D%3D'
const secureWebSessionCookie = '__Secure-better-auth.session_token=securewebtoken.sig%3D%3D'
const createApp = (settings = ssoSettings, fetchFn?: typeof fetch) =>
  new Elysia({ prefix: '/v1' }).use(createSsoDesktopCallbackRoutes(settings, fetchFn))

const startFlow = async (
  port = 17421,
  state: string | null = clientState,
  options: { origin?: string; headers?: HeadersInit; providerId?: string } = {},
) => {
  const ssoRequests: { providerId: string; callbackURL: string; errorCallbackURL: string }[] = []
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    ssoRequests.push(JSON.parse(String(init?.body)))
    return Response.json(
      { url: 'https://idp.example.test/authorize' },
      { headers: { 'set-cookie': 'better-auth.state=state-cookie; HttpOnly' } },
    )
  }) as typeof fetch
  const app = createApp({ ...ssoSettings, betterAuthUrl: options.origin ?? ssoSettings.betterAuthUrl }, fakeFetch)
  const query = new URLSearchParams({
    loopback_port: String(port),
    ...(state && { client_state: state }),
    ...(options.providerId && { provider_id: options.providerId }),
  })
  const response = await app.handle(
    new Request(`${options.origin ?? 'http://localhost'}/v1/api/auth/sso/desktop-initiate?${query}`, {
      headers: options.headers,
    }),
  )
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${nonceCookieName}=`))!
    .split(';')[0]
  return { app, response, cookie, callback: new URL(ssoRequests[0].callbackURL), ssoRequest: ssoRequests[0] }
}

const complete = (
  flow: Awaited<ReturnType<typeof startFlow>>,
  options: { cookie?: string; session?: string | null; query?: Record<string, string | null> } = {},
) => {
  const url = new URL(flow.callback)
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value === null) {
      url.searchParams.delete(key)
    } else {
      url.searchParams.set(key, value)
    }
  }
  return flow.app.handle(
    new Request(url, {
      headers: {
        cookie: [options.cookie ?? flow.cookie, options.session === undefined ? sessionCookie : options.session]
          .filter(Boolean)
          .join('; '),
      },
    }),
  )
}

describe('SSO desktop routes', () => {
  it('starts the sign-in on the connection the app chose', async () => {
    const flow = await startFlow(17421, clientState, { providerId: 'keycloak' })
    expect(flow.ssoRequest.providerId).toBe('keycloak')
  })

  it('refuses a malformed provider id', async () => {
    const response = await createApp().handle(
      new Request('http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=17421&provider_id=..%2Fregister'),
    )
    expect(response.status).toBe(422)
  })

  it('is unavailable in consumer mode', async () => {
    const app = createApp({ authMode: 'consumer' } as Settings)
    const response = await app.handle(
      new Request('http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=17421'),
    )
    expect(response.status).toBe(404)
  })

  it.each([17421, 17422, 17423])('binds and completes a sign-in on registered port %d', async (port) => {
    const flow = await startFlow(port)
    expect(flow.response.status).toBe(302)
    expect(flow.response.headers.get('location')).toBe('https://idp.example.test/authorize')
    expect(flow.ssoRequest.providerId).toBe('sso')
    expect(flow.ssoRequest.errorCallbackURL).toBe(flow.ssoRequest.callbackURL)
    expect(flow.callback.searchParams.get('client_state')).toBe(clientState)
    expect(flow.callback.searchParams.get('callback_state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(flow.response.headers.getSetCookie()).toContain('better-auth.state=state-cookie; HttpOnly')
    const nonce = flow.response.headers.getSetCookie().find((value) => value.startsWith(`${nonceCookieName}=`))!
    expect(nonce).toContain('HttpOnly; SameSite=Lax; Path=/v1/api/auth/sso; Max-Age=600')
    const response = await complete(flow)
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe(`http://127.0.0.1:${port}`)
    expect(location.searchParams.get('token')).toBe('rawtoken.sig==')
    expect(location.searchParams.get('client_state')).toBe(clientState)
    expect(location.searchParams.has('callback_state')).toBe(false)
    const clearedCookies = response.headers.getSetCookie()
    expect(clearedCookies.some((c) => c.startsWith(`${nonceCookieName}=;`) && c.includes('Max-Age=0'))).toBe(true)
    expect(
      clearedCookies.some(
        (c) =>
          c.startsWith(`${desktopSessionCookieName}=;`) &&
          c.includes(`Path=${desktopCallbackPath}`) &&
          c.includes('Max-Age=0'),
      ),
    ).toBe(true)
    expect(clearedCookies.some((c) => c.includes('better-auth.session_token'))).toBe(false)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  })

  it.each([
    { origin: 'http://localhost:8000', session: sessionCookie, token: 'rawtoken.sig==' },
    { origin: 'https://app.example.test', session: secureSessionCookie, token: 'securetoken.sig==' },
  ])('reads the session cookie for $origin', async ({ origin, session, token }) => {
    const flow = await startFlow(17421, clientState, { origin })
    expect(flow.callback.origin).toBe(origin)
    const response = await complete(flow, { session })
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('http://127.0.0.1:17421')
    expect(location.searchParams.get('token')).toBe(token)
    expect(location.searchParams.get('client_state')).toBe(clientState)
  })

  it.each([`${sessionCookie}; ${secureSessionCookie}`, `${secureSessionCookie}; ${sessionCookie}`])(
    'prefers the secure desktop handoff cookie regardless of header order: %s',
    async (session) => {
      const flow = await startFlow(17421, clientState, { origin: 'https://app.example.test' })
      const response = await complete(flow, { session })
      expect(response.status).toBe(302)
      expect(new URL(response.headers.get('location')!).searchParams.get('token')).toBe('securetoken.sig==')
      expect(
        response.headers
          .getSetCookie()
          .some((c) => c.startsWith(`__Secure-${desktopSessionCookieName}=;`) && c.includes('; Secure')),
      ).toBe(true)
    },
  )

  it.each([webSessionCookie, secureWebSessionCookie])(
    'ignores the browser web session cookie %s when no desktop handoff cookie is present',
    async (browserCookie) => {
      const response = await complete(await startFlow(), { session: browserCookie })
      expect(response.status).toBe(401)
      expect(await response.text()).toContain('Session not found')
    },
  )

  it('hands back only the desktop handoff token and leaves the browser web session cookie untouched', async () => {
    const flow = await startFlow()
    const response = await complete(flow, { session: `${webSessionCookie}; ${sessionCookie}` })
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get('location')!).searchParams.get('token')).toBe('rawtoken.sig==')
    expect(response.headers.getSetCookie().some((c) => c.includes('better-auth.session_token'))).toBe(false)
  })

  it.each(['0', '80', '9999', '-1', 'abc'])('rejects an invalid loopback port %s', async (port) => {
    const app = createApp()
    const response = await app.handle(
      new Request(`http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=${port}`),
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Invalid loopback port')
    expect((await complete(await startFlow(), { query: { loopback_port: port } })).status).toBe(400)
  })

  it.each<{ origin: string; headers: HeadersInit; secure: boolean }>([
    { origin: 'http://localhost', headers: {}, secure: false },
    { origin: 'https://app.example.test', headers: {}, secure: true },
    { origin: 'http://localhost', headers: { 'x-forwarded-proto': 'https' }, secure: true },
  ])('sets Secure on the nonce cookie for HTTPS: $origin $headers', async ({ origin, headers, secure }) => {
    const flow = await startFlow(17421, clientState, { origin, headers })
    const nonce = flow.response.headers.getSetCookie().find((value) => value.startsWith(`${nonceCookieName}=`))!
    expect(nonce.includes('; Secure')).toBe(secure)
  })

  it.each(['', 'short', 'a'.repeat(129), 'x&token=attacker', 'a'.repeat(42) + '='])(
    'rejects malformed app state %s',
    async (state) => {
      const app = createApp()
      const response = await app.handle(
        new Request(
          `http://localhost/v1/api/auth/sso/desktop-initiate?${new URLSearchParams({ loopback_port: '17421', client_state: state })}`,
        ),
      )
      expect(response.status).toBe(422)
    },
  )

  it('keeps new-backend compatibility for older clients while binding their browser callback', async () => {
    const flow = await startFlow(17421, null)
    expect(flow.callback.searchParams.has('client_state')).toBe(false)
    const response = await complete(flow)
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get('location')!).searchParams.has('client_state')).toBe(false)
  })

  it.each<{ label: string; query: Record<string, string | null> }>([
    { label: 'client state changed', query: { client_state: 'b'.repeat(43) } },
    { label: 'client state removed', query: { client_state: null } },
    { label: 'port changed', query: { loopback_port: '17422' } },
    { label: 'binding changed', query: { callback_state: 'b'.repeat(43) } },
  ])('rejects a modified callback: $label', async ({ query }) => {
    const response = await complete(await startFlow(), { query })
    expect(response.status).toBe(403)
    expect(response.headers.has('location')).toBe(false)
  })

  it('rejects callbacks with missing binding even if a nonce cookie is present', async () => {
    const response = await complete(await startFlow(), { query: { callback_state: null } })
    expect(response.status).toBe(422)
    expect(response.headers.has('location')).toBe(false)
  })

  it.each(['', `${nonceCookieName}=unrelated-nonce`])(
    'rejects a missing or unrelated browser nonce',
    async (cookie) => {
      const response = await complete(await startFlow(), { cookie })
      expect(response.status).toBe(403)
      expect(response.headers.has('location')).toBe(false)
    },
  )

  it('rejects an earlier flow after another initiation replaces its cookie', async () => {
    const first = await startFlow()
    const second = await startFlow()
    expect(first.cookie).not.toBe(second.cookie)
    const response = await complete(first, { cookie: second.cookie })
    expect(response.status).toBe(403)
  })

  it('rejects a caller-chosen cookie and binding without a server signature', async () => {
    const nonce = 'attacker-chosen-nonce'
    const binding = createHmac('sha256', nonce)
      .update(JSON.stringify([17421, clientState]))
      .digest('base64url')
    const response = await complete(await startFlow(), {
      cookie: `${nonceCookieName}=${nonce}`,
      query: { callback_state: binding },
    })
    expect(response.status).toBe(403)
    expect(response.headers.has('location')).toBe(false)
  })

  it('requires a session only on the success path', async () => {
    const response = await complete(await startFlow(), { session: null })
    expect(response.status).toBe(401)
    expect(await response.text()).toContain('Session not found')
  })

  it('binds the error path and treats an error code as one inert value', async () => {
    const response = await complete(await startFlow(), { session: null, query: { error: 'x&token=evil' } })
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('error')).toBe('x&token=evil')
    expect(location.searchParams.get('client_state')).toBe(clientState)
    expect(location.searchParams.has('token')).toBe(false)
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('never forwards a forged error to the app', async () => {
    const response = await complete(await startFlow(), {
      query: { error: 'access_denied', client_state: 'b'.repeat(43) },
    })
    expect(response.status).toBe(403)
    expect(response.headers.has('location')).toBe(false)
  })
})

describe('SSO desktop error page', () => {
  it('titles the page with the branding app name, HTML-escaped', async () => {
    const app = createApp({ ...ssoSettings, branding: { appName: 'Acme <AI> & Co' } } as Settings)
    const res = await app.handle(new Request('http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=1'))
    expect(await res.text()).toContain('<title>Acme &lt;AI&gt; &amp; Co</title>')
  })

  it('declares UTF-8, so a name in any script survives', async () => {
    const app = createApp({ ...ssoSettings, branding: { appName: 'サンダー' } } as Settings)
    const res = await app.handle(new Request('http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=1'))
    expect(await res.text()).toContain('<meta charset="utf-8"><title>サンダー</title>')
  })

  it('falls back to Thunderbolt without branding', async () => {
    const res = await createApp().handle(
      new Request('http://localhost/v1/api/auth/sso/desktop-initiate?loopback_port=1'),
    )
    expect(await res.text()).toContain('<title>Thunderbolt</title>')
  })
})

describe('isolateDesktopSsoSessionCookie', () => {
  const baseUrl = 'http://localhost:8000'
  const desktopLocation = `${baseUrl}${desktopCallbackPath}?loopback_port=17421&callback_state=${'c'.repeat(43)}`
  const makeRequest = (url = `${baseUrl}/v1/api/auth/sso/callback/sso`, headers: HeadersInit = {}) =>
    new Request(url, { headers })
  const makeRedirect = (location: string, setCookies: string[], extra: Record<string, string> = {}) => {
    const headers = new Headers({ location, ...extra })
    for (const cookie of setCookies) {
      headers.append('set-cookie', cookie)
    }
    return new Response(null, { status: 302, headers })
  }

  it('moves better-auth.session_token to the path-scoped desktop handoff cookie and preserves other cookies', () => {
    const response = makeRedirect(
      desktopLocation,
      [
        'better-auth.state=; Max-Age=0; Path=/; HttpOnly',
        'better-auth.session_token=desktop.sig%3D%3D; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax',
      ],
      { 'set-auth-token': 'desktop.sig==' },
    )

    const out = isolateDesktopSsoSessionCookie(makeRequest(), response, baseUrl)
    const cookies = out.headers.getSetCookie()

    expect(out.status).toBe(302)
    expect(out.headers.get('location')).toBe(desktopLocation)
    expect(out.headers.get('set-auth-token')).toBeNull()
    expect(cookies).toContain('better-auth.state=; Max-Age=0; Path=/; HttpOnly')
    expect(cookies.some((c) => c.includes('better-auth.session_token'))).toBe(false)
    expect(cookies).toContain(
      `${desktopSessionCookieName}=desktop.sig%3D%3D; HttpOnly; SameSite=Lax; Path=${desktopCallbackPath}; Max-Age=120`,
    )
  })

  it.each<{ label: string; url: string; headers: HeadersInit; cookie: string }>([
    {
      label: '__Secure- session cookie',
      url: 'https://app.example.test/v1/api/auth/sso/callback/sso',
      headers: {},
      cookie: '__Secure-better-auth.session_token=desktop.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax; Secure',
    },
    {
      label: 'Secure attribute without prefix',
      url: 'http://localhost:8000/v1/api/auth/sso/callback/sso',
      headers: {},
      cookie: 'better-auth.session_token=desktop.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax; Secure',
    },
    {
      label: 'x-forwarded-proto https',
      url: 'http://localhost:8000/v1/api/auth/sso/callback/sso',
      headers: { 'x-forwarded-proto': 'https' },
      cookie: 'better-auth.session_token=desktop.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax',
    },
  ])('emits a __Secure- handoff cookie for HTTPS ($label)', ({ url, headers, cookie }) => {
    const origin = new URL(url).origin
    const response = makeRedirect(`${origin}${desktopCallbackPath}?loopback_port=17421`, [cookie])

    const out = isolateDesktopSsoSessionCookie(makeRequest(url, headers), response, origin)
    expect(out.headers.getSetCookie()).toEqual([
      `__Secure-${desktopSessionCookieName}=desktop.sig%3D%3D; HttpOnly; SameSite=Lax; Path=${desktopCallbackPath}; Max-Age=120; Secure`,
    ])
  })

  it('matches relative desktop-callback locations and trailing slashes on betterAuthUrl', () => {
    const response = makeRedirect(`${desktopCallbackPath}?loopback_port=17421`, [
      'better-auth.session_token=desktop.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax',
    ])

    const out = isolateDesktopSsoSessionCookie(makeRequest(), response, `${baseUrl}/`)
    expect(out.headers.getSetCookie()).toEqual([
      `${desktopSessionCookieName}=desktop.sig%3D%3D; HttpOnly; SameSite=Lax; Path=${desktopCallbackPath}; Max-Age=120`,
    ])
  })

  it('drops an empty session clearing cookie rather than clearing the browser web session', () => {
    const response = makeRedirect(desktopLocation, [
      'better-auth.session_token=; Max-Age=0; Path=/; HttpOnly',
      'better-auth.state=; Max-Age=0; Path=/; HttpOnly',
    ])

    const out = isolateDesktopSsoSessionCookie(makeRequest(), response, baseUrl)
    expect(out.headers.getSetCookie()).toEqual(['better-auth.state=; Max-Age=0; Path=/; HttpOnly'])
  })

  it.each<{ label: string; response: Response }>([
    {
      label: 'web SSO redirect',
      response: makeRedirect('http://localhost:1420/', [
        'better-auth.session_token=web.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax',
      ]),
    },
    {
      label: 'foreign origin targeting same path',
      response: makeRedirect(`https://evil.example${desktopCallbackPath}?loopback_port=17421`, [
        'better-auth.session_token=web.sig%3D%3D; Path=/; HttpOnly; SameSite=Lax',
      ]),
    },
    {
      label: 'non-redirect response',
      response: new Response('{}', {
        status: 200,
        headers: { 'set-cookie': 'better-auth.session_token=web.sig%3D%3D; Path=/; HttpOnly' },
      }),
    },
    {
      label: 'desktop error redirect without a session cookie',
      response: makeRedirect(`${desktopLocation}&error=ACCESS_BLOCKED`, [
        'better-auth.state=; Max-Age=0; Path=/; HttpOnly',
      ]),
    },
  ])('leaves $label untouched', ({ response }) => {
    expect(isolateDesktopSsoSessionCookie(makeRequest(), response, baseUrl)).toBe(response)
  })
})
