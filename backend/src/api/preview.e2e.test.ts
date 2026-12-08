/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'

import {
  authHeaders,
  createTestApp,
  createTestUpstream,
  createUpstreamRouter,
  type TestAppHandle,
} from '@/test-utils/e2e'

/** POST `url` to /v1/preview as the handle's signed-in user. */
const postPreview = (handle: TestAppHandle, url: string) =>
  handle.app.handle(
    new Request(`http://localhost/v1/preview`, {
      method: 'POST',
      headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }),
  )

/** A fetch that never answers and rejects with the abort reason once the caller's signal fires. */
const hangingFetch: typeof fetch = Object.assign(
  (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }),
  { preconnect: () => {} },
)

const buildHtml = (body: string) => `<!doctype html><html><head>${body}</head><body></body></html>`

describe('GET /v1/preview — e2e', () => {
  let handle: TestAppHandle

  afterEach(async () => {
    if (handle) {
      await handle.cleanup()
    }
  })

  it('returns OG metadata with HTTPS-upgraded image, title, summary, siteName', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () =>
        new Response(
          buildHtml(`
          <meta property="og:title" content="Hello &amp; world" />
          <meta property="og:description" content="A &quot;short&quot; summary" />
          <meta property="og:image" content="http://preview.test/cover.png" />
          <meta property="og:site_name" content="Preview Test" />
        `),
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/article' }),
      }),
    )
    expect(res.status).toBe(200)
    // Italo's review: per-user 10 min cache; no shared/CDN cache (`private`).
    expect(res.headers.get('cache-control')).toBe('private, max-age=600')
    const data = (await res.json()) as Record<string, string | null>
    expect(data.title).toBe('Hello & world')
    expect(data.summary).toBe('A "short" summary')
    expect(data.siteName).toBe('Preview Test')
    // http:// in og:image is auto-upgraded.
    expect(data.previewImageUrl).toBe('https://preview.test/cover.png')
  })

  it('returns all-null when the page has no OG tags', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () =>
        new Response(buildHtml('<title>plain</title>'), {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/empty' }),
      }),
    )
    expect(res.status).toBe(200)
    // Successful extraction with no OG tags is a legitimate result — cache it.
    expect(res.headers.get('cache-control')).toBe('private, max-age=600')
    const data = (await res.json()) as Record<string, string | null>
    expect(data.title).toBeNull()
    expect(data.summary).toBeNull()
    expect(data.previewImageUrl).toBeNull()
    expect(data.siteName).toBeNull()
  })

  it('returns an uncached 502 with the unavailable code when upstream returns a lasting error status', async () => {
    const upstream = createTestUpstream('preview.test', () => new Response('gone', { status: 410 }))
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/down' }),
      }),
    )
    // A 502, not an empty preview, so the app never saves the outage as the page's preview.
    expect(res.status).toBe(502)
    // Transient upstream failures must not stick in the per-user cache for 10 minutes.
    expect(res.headers.get('cache-control')).not.toBe('private, max-age=600')
    expect(await res.json()).toEqual({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' })
  })

  it('rejects targets that resolve to a private address with 400', async () => {
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://127.0.0.1/secret' }),
      }),
    )
    expect(res.status).toBe(400)
  })

  it('returns 401 for unauthenticated requests', async () => {
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/x' }),
      }),
    )
    expect(res.status).toBe(401)
  })

  it('derives the upstream Accept-Language chain from the app language', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () =>
        new Response(buildHtml('<meta property="og:title" content="Olá" />'), {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: {
          ...authHeaders(handle.bearerToken),
          'Content-Type': 'application/json',
          'X-App-Language': 'pt-BR',
        },
        body: JSON.stringify({ url: 'https://preview.test/artigo' }),
      }),
    )
    expect(res.status).toBe(200)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]?.headers.get('accept-language')).toBe('pt-BR,pt;q=0.9,en;q=0.8')
    // Only the derived chain crosses to the third party — never the client's own header.
    expect(upstream.requests[0]?.headers.get('x-app-language')).toBeNull()
    expect(((await res.json()) as Record<string, string | null>).title).toBe('Olá')
  })

  it('sends the English chain when the app language is absent or not a shipped locale', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response(buildHtml(''), { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const postPreview = async (headers: Record<string, string>) => {
      const res = await handle.app.handle(
        new Request(`http://localhost/v1/preview`, {
          method: 'POST',
          headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ url: 'https://preview.test/article' }),
        }),
      )
      // Asserted here so a 400/401 fails as itself rather than as an empty
      // upstream-request list, which reads like the language logic broke.
      expect(res.status).toBe(200)
    }

    await postPreview({})
    // An unshipped tag is not forwarded, so it lands on the same default as no header.
    await postPreview({ 'X-App-Language': 'zh-CN' })

    expect(upstream.requests.map((r) => r.headers.get('accept-language'))).toEqual(['en-US,en;q=0.9', 'en-US,en;q=0.9'])
  })

  // --- SSRF advisory regression (thunderbolt_SSRF.md) ---
  // The advisory claims a path-style `GET /link-preview/[target_url]` endpoint
  // with no validation. That route does not exist, and the real `POST /v1/preview`
  // blocks every claimed vector. These tests pin that down at the endpoint level.

  it('does not expose the advisory path-style /link-preview endpoint (404)', async () => {
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request('http://localhost/link-preview/http%3A%2F%2F127.0.0.1%3A8000%2Fv1%2Fhealth', {
        headers: authHeaders(handle.bearerToken),
      }),
    )
    expect(res.status).toBe(404)
  })

  it('rejects the advisory PoC loopback target with 400', async () => {
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:8000/v1/health' }),
      }),
    )
    expect(res.status).toBe(400)
  })

  it('rejects a decimal-encoded loopback target (http://2130706433/) with 400', async () => {
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://2130706433/' }),
      }),
    )
    expect(res.status).toBe(400)
  })

  it('blocks a hostname that resolves to a private address (DNS rebinding) without leaking', async () => {
    // The default e2e resolver maps `private.test` → 192.168.1.1, so the
    // hostname passes the literal pre-check but is blocked at DNS-pin time.
    handle = await createTestApp({})
    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://private.test/latest/meta-data/' }),
      }),
    )
    // Blocked safe-fetch surfaces as an unavailable page, never cached.
    expect(res.status).toBe(502)
    expect(res.headers.get('cache-control')).not.toBe('private, max-age=600')
    expect(await res.json()).toEqual({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' })
  })

  // Only a failure that says something about the URL carries the code, which the app remembers for 12 hours.
  // One that may be ours or brief answers without it, so the next view asks again.
  describe('failures the app should retry', () => {
    it('answers 504 without the unavailable code when our deadline passes', async () => {
      handle = await createTestApp({ fetchFn: hangingFetch, previewFetchTimeoutMs: 20 })

      const res = await postPreview(handle, 'https://preview.test/slow')

      expect(res.status).toBe(504)
      expect(res.headers.get('cache-control')).not.toBe('private, max-age=600')
      expect(await res.json()).toEqual({ error: 'Preview timed out' })
    })

    it('answers 502 without the unavailable code when the connection fails', async () => {
      const failingFetch: typeof fetch = Object.assign(
        async () => {
          throw new TypeError('fetch failed')
        },
        { preconnect: () => {} },
      )
      handle = await createTestApp({ fetchFn: failingFetch })

      const res = await postPreview(handle, 'https://preview.test/reset')

      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'Preview fetch failed' })
    })

    it("answers 502 without the unavailable code for a publisher's server error or rate limit", async () => {
      const upstream = createTestUpstream(
        'preview.test',
        (req) => new Response('try later', { status: Number(new URL(req.url).pathname.slice(1)) }),
      )
      handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

      for (const status of [500, 503, 429]) {
        const res = await postPreview(handle, `https://preview.test/${status}`)

        expect(res.status).toBe(502)
        expect(await res.json()).toEqual({ error: 'Preview fetch failed' })
      }
    })

    it('answers 502 without the unavailable code when the resolver fails', async () => {
      handle = await createTestApp({
        dnsLookup: async () => {
          throw Object.assign(new Error('getaddrinfo EAI_AGAIN preview.test'), { code: 'EAI_AGAIN' })
        },
      })

      const res = await postPreview(handle, 'https://preview.test/resolver-down')

      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'Preview fetch failed' })
    })

    it('answers 502 without the unavailable code when DNS finds no address', async () => {
      handle = await createTestApp({ dnsLookup: async () => [] })

      const res = await postPreview(handle, 'https://preview.test/unresolved')

      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'Preview fetch failed' })
    })
  })

  it('answers 502 with the unavailable code for an empty page', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response('', { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postPreview(handle, 'https://preview.test/blank')

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' })
  })

  it('answers 502 with the unavailable code for a domain that does not exist', async () => {
    handle = await createTestApp({
      dnsLookup: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND invented.test'), { code: 'ENOTFOUND' })
      },
    })

    const res = await postPreview(handle, 'https://invented.test/page')

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' })
  })

  it('answers 502 with the unavailable code for a redirect loop', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response(null, { status: 302, headers: { location: 'https://preview.test/loop' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postPreview(handle, 'https://preview.test/loop')

    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'Preview unavailable', code: 'PREVIEW_UNAVAILABLE' })
  })
})
