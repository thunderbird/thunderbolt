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

  it('does not cache the empty-fallback when upstream returns a non-OK status', async () => {
    const upstream = createTestUpstream('preview.test', () => new Response('bad gateway', { status: 502 }))
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await handle.app.handle(
      new Request(`http://localhost/v1/preview`, {
        method: 'POST',
        headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/down' }),
      }),
    )
    expect(res.status).toBe(200)
    // Transient upstream failures must not stick in the per-user cache for 10 minutes.
    expect(res.headers.get('cache-control')).not.toBe('private, max-age=600')
    const data = (await res.json()) as Record<string, string | null>
    expect(data.title).toBeNull()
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
    // Blocked safe-fetch surfaces as the empty fallback, never cached.
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).not.toBe('private, max-age=600')
    const data = (await res.json()) as Record<string, string | null>
    expect(data.title).toBeNull()
    expect(data.previewImageUrl).toBeNull()
  })
})

const pngBytes = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
  0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

const postImage = (handle: TestAppHandle, url: string, headers: Record<string, string> = {}) =>
  handle.app.handle(
    new Request('http://localhost/v1/preview/image', {
      method: 'POST',
      headers: { ...authHeaders(handle.bearerToken), 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ url }),
    }),
  )

describe('POST /v1/preview/image — e2e', () => {
  let handle: TestAppHandle

  afterEach(async () => {
    if (handle) {
      await handle.cleanup()
    }
  })

  it('returns the image bytes from the API origin and does not forward the session', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postImage(handle, 'http://preview.test/cover.png')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toBe('private, max-age=600')
    expect(res.headers.get('content-security-policy')).toBe('sandbox')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(pngBytes)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]?.url).toBe('https://preview.test/cover.png')
    expect(upstream.requests[0]?.headers.get('authorization')).toBeNull()
    expect(upstream.requests[0]?.headers.get('cookie')).toBeNull()
  })

  it('does not return a non-image body or cache it', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response('<html>secret</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postImage(handle, 'https://preview.test/page.html')

    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBeNull()
    expect(await res.text()).toBe('Image unavailable')
  })

  it('refuses an image larger than 2MB', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () =>
        new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(2 * 1024 * 1024 + 1) },
        }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postImage(handle, 'https://preview.test/huge.png')

    expect(res.status).toBe(413)
    expect(await res.text()).toBe('Image too large')
  })

  it('turns an upstream failure into 404 instead of the upstream status', async () => {
    const upstream = createTestUpstream('preview.test', () => new Response('no', { status: 401 }))
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postImage(handle, 'https://preview.test/cover.png')

    expect(res.status).toBe(404)
  })

  it('rejects a redirect onto plain http', async () => {
    const upstream = createTestUpstream(
      'preview.test',
      () => new Response(null, { status: 302, headers: { location: 'http://preview.test/cover.png' } }),
    )
    handle = await createTestApp({ fetchFn: createUpstreamRouter({ 'preview.test': upstream }) })

    const res = await postImage(handle, 'https://preview.test/cover.png')

    expect(res.status).toBe(400)
    expect(await res.text()).toBe('Invalid URL')
  })

  it('rejects a private target and a DNS-rebinding hostname without echoing the address', async () => {
    const fetchFn = (() => {
      throw new Error('upstream should not be called')
    }) as unknown as typeof fetch
    handle = await createTestApp({ fetchFn })

    const literal = await postImage(handle, 'https://127.0.0.1/secret.png')
    expect(literal.status).toBe(400)
    expect(await literal.text()).toBe('Internal URLs are not allowed')

    const rebound = await postImage(handle, 'https://private.test/cover.png')
    expect(rebound.status).toBe(400)
    expect(await rebound.text()).toBe('Invalid URL')
  })

  it('returns 401 for an unauthenticated request and 404 for GET', async () => {
    handle = await createTestApp({})
    const unauthenticated = await handle.app.handle(
      new Request('http://localhost/v1/preview/image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://preview.test/cover.png' }),
      }),
    )
    expect(unauthenticated.status).toBe(401)

    const get = await handle.app.handle(
      new Request('http://localhost/v1/preview/image', { headers: authHeaders(handle.bearerToken) }),
    )
    expect(get.status).toBe(404)
  })
})
