/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { realFetch } from '@/test-utils/real-fetch'
import type { DnsLookup } from '@/utils/url-validation'
import { orgProviderDefaultUrls, type OrgCreatableProviderType } from '@shared/org-connections'
import { afterEach, describe, expect, it } from 'bun:test'
import { testOrgProviderUpstream } from './upstream'

const key = 'sk-test-upstream-0123'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const privateDns: DnsLookup = async () => [{ address: '10.0.0.7', family: 4 }]
const loopback = { fetchFn: realFetch }

type Seen = { url: string; headers: Headers }

/** A fetch that records each request and answers with `status`, with a body that quotes the key. */
const fakeFetch = (status: number) => {
  const seen: Seen[] = []
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(`upstream says: bad key ${key}`, { status })
  }) as typeof fetch
  return { seen, fetchFn }
}

type Server = ReturnType<typeof Bun.serve>
const servers: Server[] = []

/** A loopback server answering every request with `respond`, recording the requests it got. */
const serve = (respond: (request: Request) => Response) => {
  const requests: { path: string; authorization: string | null }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get('authorization') })
      return respond(request)
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, requests }
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true)
  }
})

describe('testOrgProviderUpstream', () => {
  const checks: [OrgCreatableProviderType, string, (headers: Headers) => void][] = [
    ['openai', '/v1/models', (headers) => expect(headers.get('authorization')).toBe(`Bearer ${key}`)],
    ['fireworks', '/inference/v1/models', (headers) => expect(headers.get('authorization')).toBe(`Bearer ${key}`)],
    ['openrouter', '/api/v1/key', (headers) => expect(headers.get('authorization')).toBe(`Bearer ${key}`)],
    [
      'anthropic',
      '/v1/models',
      (headers) => {
        expect(headers.get('x-api-key')).toBe(key)
        expect(headers.get('anthropic-version')).toBe('2023-06-01')
        expect(headers.get('authorization')).toBeNull()
      },
    ],
  ]

  for (const [provider, path, checkHeaders] of checks) {
    it(`reads ${path} with the key for ${provider}, and reports a refused key as auth`, async () => {
      const ok = fakeFetch(200)
      const url = orgProviderDefaultUrls[provider as Exclude<OrgCreatableProviderType, 'custom'>]
      expect(
        await testOrgProviderUpstream({ provider, url, key }, { fetchFn: ok.fetchFn, dnsLookup: publicDns }),
      ).toEqual({ ok: true })
      expect(new URL(ok.seen[0].url).pathname).toBe(path)
      expect(ok.seen[0].headers.get('host')).toBe(new URL(url).hostname)
      checkHeaders(ok.seen[0].headers)

      const refused = fakeFetch(401)
      expect(
        await testOrgProviderUpstream({ provider, url, key }, { fetchFn: refused.fetchFn, dnsLookup: publicDns }),
      ).toEqual({ ok: false, reason: 'auth' })
    })
  }

  it('reads /models on a custom server, with a bearer only when there is a key', async () => {
    const server = serve(() => Response.json({ data: [] }))
    expect(await testOrgProviderUpstream({ provider: 'custom', url: `${server.url}/v1/`, key }, loopback)).toEqual({
      ok: true,
    })
    expect(await testOrgProviderUpstream({ provider: 'custom', url: `${server.url}/v1`, key: null }, loopback)).toEqual(
      {
        ok: true,
      },
    )
    expect(server.requests).toEqual([
      { path: '/v1/models', authorization: `Bearer ${key}` },
      { path: '/v1/models', authorization: null },
    ])
  })

  it('maps each failure to a reason code and never returns the body', async () => {
    const cases: [number, string][] = [
      [403, 'auth'],
      [404, 'not_found'],
      [429, 'rate_limit'],
      [500, 'upstream_error'],
      [503, 'upstream_error'],
      [400, 'upstream_error'],
    ]
    for (const [status, reason] of cases) {
      const { fetchFn } = fakeFetch(status)
      const result = await testOrgProviderUpstream(
        { provider: 'openai', url: orgProviderDefaultUrls.openai, key },
        { fetchFn, dnsLookup: publicDns },
      )
      expect(result).toEqual({ ok: false, reason } as never)
      expect(JSON.stringify(result)).not.toContain(key)
    }
  })

  it('reports a refused connection as connection', async () => {
    const server = serve(() => new Response(null))
    const closedUrl = server.url
    servers.splice(0).forEach((s) => s.stop(true))
    expect(await testOrgProviderUpstream({ provider: 'custom', url: `${closedUrl}/v1`, key }, loopback)).toEqual({
      ok: false,
      reason: 'connection',
    })
  })

  it('refuses a host that resolves to a private address, before any request', async () => {
    const { seen, fetchFn } = fakeFetch(200)
    expect(
      await testOrgProviderUpstream(
        { provider: 'custom', url: 'https://models.example.com/v1', key },
        { fetchFn, dnsLookup: privateDns },
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toEqual([])
  })

  it('never follows a redirect, so the key never reaches the second origin', async () => {
    const elsewhere = serve(() => Response.json({ data: [] }))
    const origin = serve(() => Response.redirect(`${elsewhere.url}/v1/models`, 302))
    expect(await testOrgProviderUpstream({ provider: 'custom', url: `${origin.url}/v1`, key }, loopback)).toEqual({
      ok: false,
      reason: 'blocked',
    })
    expect(origin.requests).toHaveLength(1)
    expect(elsewhere.requests).toEqual([])
  })

  it('never follows a redirect through the SSRF guard either', async () => {
    const seen: string[] = []
    const fetchFn = (async (input: Parameters<typeof fetch>[0]) => {
      seen.push(String(input))
      return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.com/v1/models' } })
    }) as typeof fetch
    expect(
      await testOrgProviderUpstream(
        { provider: 'openai', url: orgProviderDefaultUrls.openai, key },
        { fetchFn, dnsLookup: publicDns },
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toHaveLength(1)
  })
})
