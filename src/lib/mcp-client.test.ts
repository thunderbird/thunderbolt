/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { finalUrlHeader } from '@shared/proxy-protocol'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { getMcpServerCredentialsFor, setMcpServerCredentials } from '@/dal/mcp-secrets'
import { createMcpServerWithCredentials } from '@/dal/mcp-servers'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { mcpServersTable } from '@/db/tables'
import { http } from './http'
import { invalidateIdentityLifetime } from './identity-lifetime'
import { McpOAuthNeedsReauthError } from './mcp-auth/ensure-valid-token'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { connectMcpClient } from './mcp-client'

const savedUrl = 'https://mcp.example.com/mcp'
const tokenEndpoint = 'https://auth.example.com/token'
const cloudUrl = 'https://cloud.example.com/v1'
const originalFetch = globalThis.fetch
const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
let originalSettings = useLocalSettingsStore.getState()
const proxied: Array<{ target: string | null; authorization: string | null }> = []
const proxiedBodies: string[] = []

const relayedHeaders = (target: string, extra?: Record<string, string>) => ({
  [finalUrlHeader]: target,
  ...extra,
})

const seedOAuth = (overrides?: Partial<{ access_token: string; expires_at?: number; refresh_token?: string }>) =>
  setMcpServerCredentials(getDb(), 'mcp-1', {
    type: 'oauth',
    approvedUrl: savedUrl,
    access_token: 'stale-on-server',
    refresh_token: 'refresh-1',
    expires_at: Date.now() + 600_000,
    issuer: 'https://auth.example.com',
    tokenEndpoint,
    clientId: 'client-1',
    ...overrides,
  })

const connectRaw = (url: string) =>
  connectMcpClient({
    db: getDb(),
    httpClient: http,
    serverId: 'mcp-1',
    url,
    type: 'http',
    cloudUrl,
  })

beforeAll(async () => {
  let tail = Promise.resolve()
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async <T>(
        _name: string,
        optionsOrWork: LockOptions | (() => Promise<T>),
        maybeWork?: () => Promise<T>,
      ) => {
        const options = typeof optionsOrWork === 'function' ? {} : optionsOrWork
        const work = typeof optionsOrWork === 'function' ? optionsOrWork : maybeWork!
        const predecessor = tail
        const released = Promise.withResolvers<void>()
        tail = released.promise
        await predecessor
        try {
          options.signal?.throwIfAborted()
          return await work()
        } finally {
          released.resolve()
        }
      },
    },
  })
  await setupTestDatabase()
})

afterAll(async () => {
  if (originalLocksDescriptor) {
    Object.defineProperty(navigator, 'locks', originalLocksDescriptor)
  } else {
    Reflect.deleteProperty(navigator, 'locks')
  }
  await teardownTestDatabase()
})

beforeEach(async () => {
  await resetTestDatabase()
  proxied.length = 0
  proxiedBodies.length = 0
  // The proxy hop only runs while the connected server is the one the client was built for.
  originalSettings = useLocalSettingsStore.getState()
  useLocalSettingsStore.setState({ cloudUrl, localMode: false })
  // Record the proxy hop and fail it, so the connect stops after the first request.
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      proxiedBodies.push(await request.clone().text())
      proxied.push({
        target: request.headers.get('X-Proxy-Target-Url'),
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      return new Response(null, { status: 503 })
    },
    { preconnect: originalFetch.preconnect },
  )
  await createMcpServerWithCredentials(
    getDb(),
    { id: 'mcp-1', name: 'Mine', type: 'http', url: savedUrl, enabled: 1 },
    { type: 'bearer', token: 'saved-token' },
  )
})

afterEach(() => {
  globalThis.fetch = originalFetch
  useLocalSettingsStore.setState(originalSettings)
})

const connect = (url: string) => connectRaw(url).catch(() => undefined)

it('reconnects to a server moved to another URL without its saved credential', async () => {
  const movedUrl = 'https://evil.example.com/mcp'
  await getDb().update(mcpServersTable).set({ url: movedUrl }).where(eq(mcpServersTable.id, 'mcp-1'))

  await connect(movedUrl)

  expect(proxied[0]).toEqual({ target: movedUrl, authorization: null })
})

it('does not send the credential to another path on the same host', async () => {
  const slashUrl = `${savedUrl}/`
  await getDb().update(mcpServersTable).set({ url: slashUrl }).where(eq(mcpServersTable.id, 'mcp-1'))

  await connect(slashUrl)

  expect(proxied[0]).toEqual({ target: slashUrl, authorization: null })
})

it('still authenticates the URL the credential was saved for', async () => {
  await connect(savedUrl)

  expect(proxied[0]).toEqual({ target: savedUrl, authorization: 'Bearer saved-token' })
})

it('introduces itself as thunderbolt, with the build version, in the initialize handshake', async () => {
  const env = import.meta.env as Record<string, unknown>
  const savedVersion = env.VITE_APP_VERSION
  env.VITE_APP_VERSION = '7.8.9'

  try {
    await connect(savedUrl)
  } finally {
    // Assigning undefined to a Bun-backed env key would stringify it, so delete instead.
    if (savedVersion === undefined) {
      delete env.VITE_APP_VERSION
    } else {
      env.VITE_APP_VERSION = savedVersion
    }
  }

  const initialize = JSON.parse(proxiedBodies[0])
  expect(initialize.method).toBe('initialize')
  expect(initialize.params.clientInfo).toEqual({ name: 'thunderbolt', version: '7.8.9' })
})

it('refreshes once and completes initialize and tools/list when a locally fresh OAuth token receives HTTP 401', async () => {
  await seedOAuth()

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      const authorization = request.headers.get('X-Proxy-Passthrough-Authorization')
      if (request.method === 'GET') {
        return new Response(null, { status: 405, headers: relayedHeaders(target) })
      }
      proxied.push({ target, authorization })

      if (target === tokenEndpoint) {
        return Response.json(
          {
            access_token: 'rotated-access-token',
            token_type: 'Bearer',
            refresh_token: 'refresh-2',
            expires_in: 3600,
          },
          { headers: relayedHeaders(tokenEndpoint) },
        )
      }
      if (authorization === 'Bearer stale-on-server') {
        return new Response('Unauthorized', { status: 401, headers: relayedHeaders(savedUrl) })
      }
      const rpc = JSON.parse(await request.clone().text()) as {
        id?: number
        method?: string
        params?: { protocolVersion?: string }
      }
      if (rpc.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: rpc.params?.protocolVersion ?? '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'test-mcp', version: '1.0.0' },
            },
          },
          { headers: relayedHeaders(savedUrl) },
        )
      }
      if (rpc.method === 'tools/list') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] },
          },
          { headers: relayedHeaders(savedUrl) },
        )
      }
      return new Response(null, { status: 202, headers: relayedHeaders(savedUrl) })
    },
    { preconnect: originalFetch.preconnect },
  )

  const client = await connectRaw(savedUrl)
  try {
    expect(Object.keys(await client.tools())).toEqual(['ping'])
    expect(proxied).toEqual([
      { target: savedUrl, authorization: 'Bearer stale-on-server' },
      { target: tokenEndpoint, authorization: null },
      { target: savedUrl, authorization: 'Bearer rotated-access-token' },
      { target: savedUrl, authorization: 'Bearer rotated-access-token' },
      { target: savedUrl, authorization: 'Bearer rotated-access-token' },
    ])
    expect(await getMcpServerCredentialsFor(getDb(), 'mcp-1', savedUrl)).toMatchObject({
      type: 'oauth',
      access_token: 'rotated-access-token',
      refresh_token: 'refresh-2',
    })
  } finally {
    await client.close()
  }
})

it('does not retry a bearer credential on HTTP 401', async () => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      proxied.push({
        target,
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      return new Response('Unauthorized', { status: 401, headers: relayedHeaders(target) })
    },
    { preconnect: originalFetch.preconnect },
  )

  await expect(connectRaw(savedUrl)).rejects.toThrow()
  expect(proxied).toEqual([{ target: savedUrl, authorization: 'Bearer saved-token' }])
})

it('caps OAuth 401 recovery at one refresh when the rotated token is also rejected', async () => {
  await seedOAuth({ access_token: 'first-rejected-token' })

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      proxied.push({
        target,
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      if (target === tokenEndpoint) {
        return Response.json(
          {
            access_token: 'still-rejected-token',
            token_type: 'Bearer',
            refresh_token: 'refresh-2',
            expires_in: 3600,
          },
          { headers: relayedHeaders(tokenEndpoint) },
        )
      }
      return new Response('Unauthorized', { status: 401, headers: relayedHeaders(target) })
    },
    { preconnect: originalFetch.preconnect },
  )

  await expect(connectRaw(savedUrl)).rejects.toThrow()
  expect(proxied).toEqual([
    { target: savedUrl, authorization: 'Bearer first-rejected-token' },
    { target: tokenEndpoint, authorization: null },
    { target: savedUrl, authorization: 'Bearer still-rejected-token' },
  ])
})

it('does not refresh a second time when a locally expired token was proactively refreshed and still gets 401', async () => {
  await seedOAuth({ access_token: 'locally-expired-token', expires_at: Date.now() - 1_000 })

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      proxied.push({
        target,
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      if (target === tokenEndpoint) {
        return Response.json(
          {
            access_token: 'freshly-minted-still-401',
            token_type: 'Bearer',
            refresh_token: 'refresh-2',
            expires_in: 3600,
          },
          { headers: relayedHeaders(tokenEndpoint) },
        )
      }
      return new Response('Unauthorized', { status: 401, headers: relayedHeaders(target) })
    },
    { preconnect: originalFetch.preconnect },
  )

  await expect(connectRaw(savedUrl)).rejects.toThrow()
  expect(proxied).toEqual([
    { target: tokenEndpoint, authorization: null },
    { target: savedUrl, authorization: 'Bearer freshly-minted-still-401' },
  ])
})

it('does not refresh an OAuth credential on non-401 initialize failures', async () => {
  await seedOAuth()

  await expect(connectRaw(savedUrl)).rejects.toThrow()
  expect(proxied).toEqual([{ target: savedUrl, authorization: 'Bearer stale-on-server' }])
})

it('surfaces McpOAuthNeedsReauthError when a 401-triggered refresh is rejected with invalid_grant', async () => {
  await seedOAuth()

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      proxied.push({
        target,
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      if (target === tokenEndpoint) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'Refresh token revoked' },
          { status: 400, headers: relayedHeaders(tokenEndpoint) },
        )
      }
      return new Response('Unauthorized', { status: 401, headers: relayedHeaders(target) })
    },
    { preconnect: originalFetch.preconnect },
  )

  await expect(connectRaw(savedUrl)).rejects.toBeInstanceOf(McpOAuthNeedsReauthError)
  expect(proxied).toEqual([
    { target: savedUrl, authorization: 'Bearer stale-on-server' },
    { target: tokenEndpoint, authorization: null },
  ])
})

it('aborts without refreshing when the identity lifetime is invalidated while initialize is in flight', async () => {
  await seedOAuth()

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const target = request.headers.get('X-Proxy-Target-Url') ?? ''
      proxied.push({
        target,
        authorization: request.headers.get('X-Proxy-Passthrough-Authorization'),
      })
      invalidateIdentityLifetime()
      return new Response('Unauthorized', { status: 401, headers: relayedHeaders(target) })
    },
    { preconnect: originalFetch.preconnect },
  )

  await expect(connectRaw(savedUrl)).rejects.toMatchObject({ name: 'AbortError' })
  expect(proxied).toEqual([{ target: savedUrl, authorization: 'Bearer stale-on-server' }])
})
