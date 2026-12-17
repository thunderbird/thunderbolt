/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type FakeMcpServer, startFakeMcpServer } from '@/test-utils/fake-mcp-server'
import { realFetch } from '@/test-utils/real-fetch'
import { clearSettingsCache } from '@/config/settings'
import type { DnsLookup } from '@/utils/url-validation'
import { orgProviderDefaultUrls, type OrgCreatableProviderType } from '@shared/org-connections'
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { orgProviderUrlRules, testOrgMcpUpstream, testOrgProviderUpstream } from './upstream'

const key = 'sk-test-upstream-0123'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const privateDns: DnsLookup = async () => [{ address: '10.0.0.7', family: 4 }]
const metadataDns: DnsLookup = async () => [{ address: '169.254.169.254', family: 4 }]
const loopback = { fetchFn: realFetch }
/** What a saved model provider URL is dialled with. */
const savedUrlPin = orgProviderUrlRules().pin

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

// A failed test logs its reason; keep that out of the output, and let a test read it.
const warn = spyOn(console, 'warn')

beforeEach(() => {
  warn.mockReset()
  warn.mockImplementation(() => {})
})

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true)
  }
})

afterAll(() => {
  warn.mockRestore()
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

  it('reaches a model server on a private network, over plain http too', async () => {
    const { seen, fetchFn } = fakeFetch(200)
    expect(
      await testOrgProviderUpstream(
        { provider: 'custom', url: 'http://llm.internal:8080/v1', key },
        { fetchFn, dnsLookup: privateDns },
        savedUrlPin,
      ),
    ).toEqual({ ok: true })
    expect(seen.map(({ url }) => url)).toEqual(['http://10.0.0.7:8080/v1/models'])
  })

  it('keeps a private network out of reach unless the caller grants it, as for a URL that is only typed', async () => {
    const { seen, fetchFn } = fakeFetch(200)
    expect(
      await testOrgProviderUpstream(
        { provider: 'custom', url: 'https://llm.internal:8080/v1', key },
        { fetchFn, dnsLookup: privateDns },
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toEqual([])
  })

  it('refuses a host that resolves to loopback or the metadata address, before any request', async () => {
    const { seen, fetchFn } = fakeFetch(200)
    expect(
      await testOrgProviderUpstream(
        { provider: 'custom', url: 'https://models.example.com/v1', key },
        { fetchFn, dnsLookup: metadataDns },
        savedUrlPin,
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toEqual([])
  })

  it('refuses plain http to a public host, so a key never crosses the internet unencrypted', async () => {
    const { seen, fetchFn } = fakeFetch(200)
    expect(
      await testOrgProviderUpstream(
        { provider: 'custom', url: 'http://models.example.com/v1', key },
        { fetchFn, dnsLookup: publicDns },
        savedUrlPin,
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toEqual([])
  })

  it('keeps plain http to a public host out even when private networks are turned off', async () => {
    process.env.ORG_PRIVATE_MODEL_URLS_ENABLED = 'false'
    clearSettingsCache()
    try {
      const { seen, fetchFn } = fakeFetch(200)
      expect(
        await testOrgProviderUpstream(
          { provider: 'custom', url: 'http://models.example.com/v1', key },
          { fetchFn, dnsLookup: publicDns },
          orgProviderUrlRules().pin,
        ),
      ).toEqual({ ok: false, reason: 'blocked' })
      expect(seen).toEqual([])
    } finally {
      delete process.env.ORG_PRIVATE_MODEL_URLS_ENABLED
      clearSettingsCache()
    }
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

describe('testOrgMcpUpstream', () => {
  const mcpServers: FakeMcpServer[] = []
  const startMcp = () => {
    const server = startFakeMcpServer([{ name: 'echo' }, { name: 'search' }])
    mcpServers.push(server)
    return server
  }

  afterEach(() => {
    for (const server of mcpServers.splice(0)) {
      server.stop()
    }
  })

  it('lists the tools, sending the key as a bearer', async () => {
    const server = startMcp()
    expect(await testOrgMcpUpstream({ type: 'http', url: server.url, key }, loopback)).toEqual({
      ok: true,
      tools: ['echo', 'search'],
    })
    const posts = server.requests.filter((request) => request.httpMethod === 'POST')
    expect(posts.length).toBeGreaterThan(0)
    expect(posts.every((request) => request.headers.get('authorization') === `Bearer ${key}`)).toBe(true)
  })

  it('reports a 401 as unauthorized, and logs only the reason and error class, never the message', async () => {
    const server = serve(() => new Response(`no access for ${key} at this url`, { status: 401 }))
    const result = await testOrgMcpUpstream({ type: 'http', url: `${server.url}/mcp`, key }, loopback)
    expect(result).toEqual({ ok: false, reason: 'unauthorized' })
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).toContain('unauthorized')
    expect(logged).not.toContain(key)
    expect(logged).not.toContain(server.url)
  })

  it('reports a 403 as unauthorized too', async () => {
    const server = serve(() => new Response('forbidden', { status: 403 }))
    expect(await testOrgMcpUpstream({ type: 'http', url: `${server.url}/mcp`, key }, loopback)).toEqual({
      ok: false,
      reason: 'unauthorized',
    })
  })

  it('reports a refused connection, a private address and a protocol failure', async () => {
    const closed = serve(() => new Response(null))
    servers.splice(0).forEach((s) => s.stop(true))
    expect(await testOrgMcpUpstream({ type: 'http', url: `${closed.url}/mcp`, key: null }, loopback)).toEqual({
      ok: false,
      reason: 'connection',
    })

    const { fetchFn, seen } = fakeFetch(200)
    expect(
      await testOrgMcpUpstream(
        { type: 'http', url: 'https://mcp.example.com/mcp', key },
        { fetchFn, dnsLookup: privateDns },
      ),
    ).toEqual({ ok: false, reason: 'blocked' })
    expect(seen).toEqual([])

    const notMcp = serve(() => new Response('<html>hello</html>', { headers: { 'content-type': 'text/html' } }))
    expect(await testOrgMcpUpstream({ type: 'http', url: `${notMcp.url}/mcp`, key: null }, loopback)).toEqual({
      ok: false,
      reason: 'protocol',
    })
  })

  it('never follows a redirect, so the key never reaches the second origin', async () => {
    const elsewhere = startMcp()
    const origin = startMcp()
    origin.state.redirectTo = elsewhere.url
    expect(await testOrgMcpUpstream({ type: 'http', url: origin.url, key }, loopback)).toEqual({
      ok: false,
      reason: 'blocked',
    })
    expect(origin.requests.length).toBeGreaterThan(0)
    expect(elsewhere.requests).toEqual([])
  })
})
