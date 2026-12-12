/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Auth-gate tests for the Haystack WebSocket endpoint. The route only matters
 * once a real ws upgrade lands, so the suite spins up Elysia on an ephemeral
 * port and connects with Bun's WebSocket.
 *
 * Auth contract:
 *  - No bearer in `Sec-WebSocket-Protocol` → close 4001.
 *  - Invalid / garbage bearer → close 4001.
 *  - Anonymous user's bearer → close 4001.
 *  - Session lookup throws → close 1013, with no frame sent.
 *  - Valid bearer → ws opens, initialize succeeds, only `thunderbolt.v1` echoed.
 *
 * The session-cookie fallback that used to live in `beforeHandle` was removed:
 * the production WS client always opens with `credentials: 'omit'`, so the
 * cookie path was dead code. Auth runs in `open()` (not `beforeHandle`) because
 * Bun's adapter can call `beforeHandle` more than once per upgrade. The bearer
 * is validated via the same Better Auth path REST uses (HMAC + DB lookup).
 */

import { wsCloseAuthUnavailable } from '@/auth/ws-bearer-auth'
import { user as userTable, session as sessionTable } from '@/db/auth-schema'
import { createApp } from '@/index'
import { wsCloseCodes } from '@/proxy/ws'
import { createTestApp, pingRoundTrip } from '@/test-utils/e2e'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { createAuth } from '@/auth/auth'
import type { Settings } from '@/config/settings'
import { inferenceUsage } from '@/db/inference-usage-schema'
import { orgAgent, orgProviderConnection } from '@/db/schema'
import { completedDeltaFrame } from '@/test-utils/haystack-frames'
import { seedDeploymentAgent, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { addTestMembership } from '@/test-utils/identity'
import type { DeploymentConnectionReader } from '@/org/deployment-connections'
import { createGatedAuth } from '@/test-utils/mock-auth'
import { createTestSettings } from '@/test-utils/settings'
import { encodeWsBearer } from '@shared/ws-bearer'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { createHmac } from 'crypto'
import { Elysia } from 'elysia'
import { ElysiaWS } from 'elysia/ws'
import type { Logger } from 'pino'
import { eq } from 'drizzle-orm'
import type { HaystackAcpDeps } from './acp-server'
import { createHaystackRoutes } from './routes'

const betterAuthSecret = 'better-auth-secret-12345678901234567890'

/** Sign a raw session token the way Better Auth's bearer plugin does. */
const signToken = (token: string): string => {
  const sig = createHmac('sha256', betterAuthSecret).update(token).digest('base64')
  return `${token}.${sig}`
}

type RunningApp = {
  listen: (port: { port: number; hostname?: string }, callback?: () => void) => unknown
  stop: (closeActiveConnections?: boolean) => Promise<void> | void
  server: { port: number } | null
}

const startApp = async (app: RunningApp): Promise<number> => {
  await new Promise<void>((resolve) => {
    app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  return app.server!.port
}

const stopApp = async (app: RunningApp): Promise<void> => {
  await Promise.race([Promise.resolve(app.stop(true)), new Promise((r) => setTimeout(r, 500))])
}

/** Wait until the WS observes `close` or `error`, returning the close info. */
const observeWsTermination = (ws: WebSocket): Promise<{ code: number; reason: string; errored: boolean }> =>
  new Promise((resolve) => {
    let settled = false
    const finish = (code: number, reason: string, errored: boolean) => {
      if (settled) {
        return
      }
      settled = true
      resolve({ code, reason, errored })
    }
    ws.addEventListener('close', (event: CloseEvent) => finish(event.code, event.reason, false))
    ws.addEventListener('error', () => finish(0, '', true))
  })

/**
 * Wait for a message from the socket: the next one, or the next that `accepts` when given. Rejects when the socket
 * closes or errors first, and drops its listeners either way.
 */
const nextMessage = (ws: WebSocket, accepts: (message: string) => boolean = () => true): Promise<string> =>
  new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const message = String(event.data)
      if (!accepts(message)) {
        return
      }
      cleanup()
      resolve(message)
    }
    const onError = () => {
      cleanup()
      reject(new Error('socket errored before message'))
    }
    const onClose = () => {
      cleanup()
      reject(new Error('socket closed before message'))
    }
    const cleanup = () => {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  })

const bearerProtocols = (bearerToken: string): string[] => [
  'thunderbolt.v1',
  `thunderbolt.bearer.${encodeWsBearer(bearerToken)}`,
]

const initializeFrame = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize' })

/** The user the gated auth signs in, a member of the org once the suite seeds them. */
const gatedUserId = 'gated-user'

/** Mount only the Haystack routes on `database`. The bearer check waits for `releaseAuth()`, or
 *  throws on `failAuth()`, so a test can hold `open()` mid-auth. */
const startGatedHaystack = async (
  database: IsolatedTestDb['db'],
  {
    deps,
    settings = {},
    deploymentConnections,
    logger,
  }: {
    deps?: HaystackAcpDeps
    settings?: Partial<Settings>
    deploymentConnections?: DeploymentConnectionReader
    logger?: Pick<Logger, 'debug' | 'error'>
  } = {},
) => {
  const authGate = Promise.withResolvers<void>()
  const auth = createGatedAuth(gatedUserId, authGate.promise)
  // The member check reads memberships through Better Auth's adapter.
  Object.defineProperty(auth, '$context', { value: createAuth(database).$context })
  const app = new Elysia().use(
    createHaystackRoutes({
      settings: createTestSettings(settings),
      auth,
      database,
      deps,
      deploymentConnections,
      logger,
    }),
  )
  await new Promise<void>((resolve) => {
    app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  return {
    url: `ws://127.0.0.1:${app.server?.port}/haystack/ws?pipeline=rag`,
    releaseAuth: () => authGate.resolve(),
    failAuth: () => authGate.reject(new Error('database down')),
    stop: async () => {
      await Promise.race([app.stop(true), new Promise((r) => setTimeout(r, 500))])
    },
  }
}

const openGatedClient = async (url: string): Promise<WebSocket> => {
  const client = new WebSocket(url, bearerProtocols('gated-bearer'))
  await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
  return client
}

/** Route deps that count the Haystack servers built. The route reads only `fetchFn` from its deps, and
 *  each `HaystackAcpServer` reads `generateSessionId` once, when built. */
const countServersBuilt = () => {
  let built = 0
  const deps: HaystackAcpDeps = {
    get generateSessionId() {
      built++
      return () => crypto.randomUUID()
    },
  }
  return { deps, built: () => built }
}

describe('WS /v1/haystack/ws — auth gating', () => {
  const cleanups: Array<() => Promise<void>> = []
  // Isolated PGlite instance for the real-`.listen()` upgrades in this suite:
  // their server-side getSession reads must not race the shared BEGIN/ROLLBACK
  // singleton (head-of-line blocking under CI starvation; the 5s `initialize`
  // timeout was the canary). Closed once in afterAll to avoid exit-99.
  let iso: IsolatedTestDb
  let connectionId: string

  // The pipeline `rag`, imported as the startup import writes it, on the stored Haystack connection.
  beforeAll(async () => {
    iso = await getSharedIsolatedTestDb()
    connectionId = await seedDeploymentConnection(iso.db, {
      provider: 'haystack',
      url: 'https://haystack.test/',
      workspace: 'ws-test',
    })
    await seedDeploymentAgent(iso.db, { slug: 'rag', name: 'RAG', connectionId })
    const now = new Date()
    await iso.db.insert(userTable).values({
      id: gatedUserId,
      name: 'Gated',
      email: 'gated@example.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await addTestMembership(iso.db, gatedUserId)
  })

  afterAll(async () => {
    // Only this suite's rows: the shared database may hold other suites' models on their own connections.
    await iso.db.delete(orgAgent).where(eq(orgAgent.providerConnectionId, connectionId))
    await iso.db.delete(orgProviderConnection).where(eq(orgProviderConnection.id, connectionId))
    await iso.db.delete(userTable).where(eq(userTable.id, gatedUserId))
  })

  afterEach(async () => {
    // Here rather than at the end of a test, so a failed or timed-out test does not leave console.error muted.
    mock.restore()
    for (const cleanup of cleanups.splice(0)) {
      await cleanup()
    }
    await iso.db.update(orgAgent).set({ enabled: true })
    await iso.db.update(orgProviderConnection).set({ enabled: true })
  })

  it('closes 4001 when no subprotocol (and therefore no bearer) is offered', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    const client = new WebSocket(`ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`)
    const term = await observeWsTermination(client)
    // Bun's native ws may surface either the application close (4001) or a
    // pre-upgrade abnormal (1006) depending on how the upgrade resolves.
    expect([4001, 1006]).toContain(term.code)
  })

  it('closes 4001 when only the carrier subprotocol is offered (no bearer entry)', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    // The server echoes `thunderbolt.v1`, so the upgrade succeeds; auth in
    // `open()` then rejects because no bearer subprotocol entry was offered.
    const client = new WebSocket(`ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`, ['thunderbolt.v1'])
    const term = await observeWsTermination(client)
    expect([4001, 1006]).toContain(term.code)
  })

  it('closes 4001 when the bearer subprotocol contains a garbage token', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`,
      bearerProtocols('not-a-real.signed-token'),
    )
    const term = await observeWsTermination(client)
    expect([4001, 1006]).toContain(term.code)
  })

  it('closes 4001 for an anonymous user even with a validly-signed bearer', async () => {
    const app = await createApp({ database: iso.db })
    const port = await startApp(app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(app as unknown as RunningApp)
    })

    const userId = `anon-${crypto.randomUUID()}`
    const sessionToken = `anon-session-${crypto.randomUUID()}`
    const now = new Date()
    await iso.db.insert(userTable).values({
      id: userId,
      name: 'Anon',
      email: `${userId}@anon.test`,
      emailVerified: false,
      isAnonymous: true,
      createdAt: now,
      updatedAt: now,
    })
    await iso.db.insert(sessionTable).values({
      id: `anon-session-row-${userId}`,
      token: sessionToken,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      userId,
      createdAt: now,
      updatedAt: now,
    })

    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`,
      bearerProtocols(signToken(sessionToken)),
    )
    const term = await observeWsTermination(client)
    expect([4001, 1006]).toContain(term.code)
  })

  it('opens the socket and answers initialize when a valid bearer is offered', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`,
      bearerProtocols(handle.bearerToken),
    )
    await new Promise<void>((resolve, reject) => {
      client.addEventListener('open', () => resolve())
      client.addEventListener('close', () => reject(new Error('closed before open')))
      client.addEventListener('error', () => reject(new Error('errored before open')))
    })

    // Browser sees only the carrier subprotocol — never the auth-bearing one.
    expect(client.protocol).toBe('thunderbolt.v1')

    // Bind the reply listener BEFORE send so no message is missed (mandatory:
    // `nextMessage` otherwise binds after send — the same late-bind race fixed
    // elsewhere). With the isolated DB the server-side bearer verify no longer
    // races the shared singleton, so this resolves in single-digit ms.
    const replyPromise = nextMessage(client)
    client.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    const raw = await replyPromise
    const reply = JSON.parse(raw)
    expect(reply.jsonrpc).toBe('2.0')
    expect(reply.id).toBe(1)
    expect(reply.result.protocolVersion).toBeGreaterThan(0)
    expect(reply.result.agentCapabilities.loadSession).toBe(true)
    client.close()
  }, 15000)

  it('closes an active socket within five seconds of session revocation', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`,
      bearerProtocols(handle.bearerToken),
    )
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const initialized = nextMessage(client)
    client.send(initializeFrame(1))
    expect(JSON.parse(await initialized).id).toBe(1)

    await handle.db.delete(sessionTable).where(eq(sessionTable.token, handle.bearerToken.split('.')[0]))
    const closed = observeWsTermination(client)
    client.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new' }))
    expect((await closed).code).toBe(4001)
  }, 15000)

  it('closes an idle socket within five seconds of session revocation', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })
    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=rag`,
      bearerProtocols(handle.bearerToken),
    )
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const initialized = nextMessage(client)
    client.send(initializeFrame(1))
    expect(JSON.parse(await initialized).id).toBe(1)

    await handle.db.delete(sessionTable).where(eq(sessionTable.token, handle.bearerToken.split('.')[0]))
    const closed = observeWsTermination(client)
    const startedAt = Date.now()
    expect((await closed).code).toBe(4001)
    expect(Date.now() - startedAt).toBeLessThan(5_500)
  }, 15000)

  it('answers an initialize the client sends before the bearer check finishes', async () => {
    const gated = await startGatedHaystack(iso.db)
    cleanups.push(gated.stop)

    const client = await openGatedClient(gated.url)
    const replyPromise = nextMessage(client)
    client.send(initializeFrame(1))
    await pingRoundTrip(client)
    gated.releaseAuth()

    expect(JSON.parse(await replyPromise).id).toBe(1)
    client.close()
  }, 15000)

  it.each([false, true])(
    'bounds JSON before serialization (authenticated: %s)',
    async (authenticated) => {
      const gated = await startGatedHaystack(iso.db)
      cleanups.push(gated.stop)
      const client = await openGatedClient(gated.url)
      if (authenticated) {
        const reply = nextMessage(client)
        gated.releaseAuth()
        client.send(initializeFrame(1))
        await reply
      }
      const stringify = spyOn(JSON, 'stringify')
      client.send('{"pad":"' + 'x'.repeat(503) + '"}')
      await pingRoundTrip(client)
      expect(stringify.mock.calls.some(([value]) => typeof value === 'object' && value?.pad)).toBe(true)
      stringify.mockClear()

      const term = observeWsTermination(client)
      client.send('['.repeat(256) + '0' + ']'.repeat(256))
      // The pong fences the synchronous handler on the vulnerable version; rejection can close before it.
      await Promise.race([pingRoundTrip(client), term])
      expect(stringify.mock.calls.some(([value]) => Array.isArray(value))).toBe(false)
      expect((await term).code).toBe(authenticated ? 1009 : wsCloseCodes.queueOverflow)
      gated.releaseAuth()
    },
    15000,
  )

  it('closes 4008 when the frames sent during the bearer check overflow the queue', async () => {
    const gated = await startGatedHaystack(iso.db)
    cleanups.push(gated.stop)

    const client = await openGatedClient(gated.url)
    const term = observeWsTermination(client)
    // One past the relay's 64-message pre-connect cap.
    for (const id of Array.from({ length: 65 }, (_, i) => i)) {
      client.send(initializeFrame(id))
    }

    expect((await term).code).toBe(wsCloseCodes.queueOverflow)
  }, 15000)

  it('builds no Haystack server for a client that closes before the bearer check finishes', async () => {
    const servers = countServersBuilt()
    const gated = await startGatedHaystack(iso.db, { deps: servers.deps })
    cleanups.push(gated.stop)

    const early = await openGatedClient(gated.url)
    early.send(initializeFrame(1))
    await pingRoundTrip(early)
    const closed = observeWsTermination(early)
    early.close()
    await closed
    // The server can run its close handler after the client sees the close; this upgrade lands after it.
    const late = await openGatedClient(gated.url)
    gated.releaseAuth()

    // The reply shows the route has run on past both bearer checks.
    const reply = nextMessage(late)
    late.send(initializeFrame(2))
    expect(JSON.parse(await reply).id).toBe(2)
    expect(servers.built()).toBe(1)
    late.close()
  }, 15000)

  it('closes 1013 without sending a frame when the bearer check throws', async () => {
    spyOn(console, 'error').mockImplementation(() => {})
    const servers = countServersBuilt()
    const gated = await startGatedHaystack(iso.db, { deps: servers.deps })
    cleanups.push(gated.stop)

    const client = await openGatedClient(gated.url)
    const frames: string[] = []
    client.addEventListener('message', (event: MessageEvent) => frames.push(String(event.data)))
    const term = observeWsTermination(client)
    client.send(initializeFrame(1))
    await pingRoundTrip(client)
    gated.failAuth()

    expect((await term).code).toBe(wsCloseAuthUnavailable)
    expect(frames).toEqual([])
    expect(servers.built()).toBe(0)
  }, 15000)

  it('builds no Haystack server for a client that closes before the bearer check throws', async () => {
    spyOn(console, 'error').mockImplementation(() => {})
    const servers = countServersBuilt()
    const gated = await startGatedHaystack(iso.db, { deps: servers.deps })
    cleanups.push(gated.stop)

    const early = await openGatedClient(gated.url)
    early.send(initializeFrame(1))
    await pingRoundTrip(early)
    const closed = observeWsTermination(early)
    early.close()
    await closed
    // Both bearer checks wait on one gate and fail in order, so the late close means the early `open()` is done.
    const late = await openGatedClient(gated.url)
    const lateTerm = observeWsTermination(late)
    gated.failAuth()

    expect((await lateTerm).code).toBe(wsCloseAuthUnavailable)
    expect(servers.built()).toBe(0)
  }, 15000)

  it.each([
    ['the pipeline is off', () => iso.db.update(orgAgent).set({ enabled: false }), {}],
    ['its connection is off', () => iso.db.update(orgProviderConnection).set({ enabled: false }), {}],
    ['ENABLED_AGENTS leaves it out', async () => {}, { enabledAgents: 'other-agent' }],
  ] as const)(
    'closes 4001 as an unknown pipeline when %s',
    async (_case, change, settings) => {
      await change()
      const gated = await startGatedHaystack(iso.db, { settings })
      cleanups.push(gated.stop)
      const client = await openGatedClient(gated.url)
      const term = observeWsTermination(client)
      gated.releaseAuth()
      expect(await term).toEqual(expect.objectContaining({ code: 4001, reason: 'unknown pipeline' }))
    },
    15000,
  )

  it('closes 4001 as an unknown pipeline for a signed-in user who is not a member', async () => {
    const membershipless = 'no-membership-user'
    const now = new Date()
    await iso.db.insert(userTable).values({
      id: membershipless,
      name: 'Outsider',
      email: 'outsider@example.test',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    try {
      const authGate = Promise.withResolvers<void>()
      const auth = createGatedAuth(membershipless, authGate.promise)
      Object.defineProperty(auth, '$context', { value: createAuth(iso.db).$context })
      const app = new Elysia().use(createHaystackRoutes({ settings: createTestSettings(), auth, database: iso.db }))
      await new Promise<void>((resolve) => app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve()))
      cleanups.push(async () => {
        await Promise.race([app.stop(true), new Promise((r) => setTimeout(r, 500))])
      })
      const client = await openGatedClient(`ws://127.0.0.1:${app.server?.port}/haystack/ws?pipeline=rag`)
      const term = observeWsTermination(client)
      authGate.resolve()
      expect(await term).toEqual(expect.objectContaining({ code: 4001, reason: 'unknown pipeline' }))
    } finally {
      await iso.db.delete(userTable).where(eq(userTable.id, membershipless))
    }
  }, 15000)

  it('closes 1013 when the pipeline lookup throws, rather than stay open with no server', async () => {
    const servers = countServersBuilt()
    const gated = await startGatedHaystack(iso.db, {
      deps: servers.deps,
      deploymentConnections: (async () => {
        throw new Error('database down')
      }) as DeploymentConnectionReader,
    })
    cleanups.push(gated.stop)
    const client = await openGatedClient(gated.url)
    const term = observeWsTermination(client)
    gated.releaseAuth()
    expect(await term).toEqual(expect.objectContaining({ code: wsCloseAuthUnavailable, reason: 'unavailable' }))
    expect(servers.built()).toBe(0)
  }, 15000)

  it("runs a prompt on the stored connection's URL and workspace, with no key when it has none", async () => {
    const upstream: { url: string; authorization: string | null; body: unknown }[] = []
    const reached = Promise.withResolvers<void>()
    const gated = await startGatedHaystack(iso.db, {
      deps: {
        generateSessionId: () => 'ses-socket',
        retryBaseDelayMs: 0,
        fetchFn: Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            upstream.push({
              url: request.url,
              authorization: request.headers.get('authorization'),
              body: await request.json(),
            })
            reached.resolve()
            return Response.json({ error: 'stub' }, { status: 400 })
          },
          { preconnect: () => undefined },
        ),
      },
    })
    cleanups.push(gated.stop)
    const client = await openGatedClient(gated.url)
    gated.releaseAuth()
    const created = nextMessage(client)
    client.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/', mcpServers: [] } }))
    await created
    client.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'ses-socket', prompt: [{ type: 'text', text: 'Hi' }] },
      }),
    )
    await reached.promise
    expect(upstream[0]).toEqual({
      url: 'https://haystack.test/api/v1/workspaces/ws-test/search_sessions',
      authorization: null,
      body: { pipeline_id: 'rag-uuid' },
    })
    client.close()
  }, 15000)

  describe('agent usage', () => {
    // A chat-stream that ends with the closing frame, which carries the turn's usage.
    const usageTurnDeps = (): HaystackAcpDeps => ({
      generateSessionId: () => 'ses-usage',
      retryBaseDelayMs: 0,
      fetchFn: Object.assign(
        async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/search_sessions')) {
            return Response.json({ search_session_id: 'deepset-sess' })
          }
          const body = [completedDeltaFrame(), '[DONE]']
            .map((frame) => `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`)
            .join('')
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        },
        { preconnect: () => undefined },
      ),
    })

    const isResponseTo = (id: number) => (message: string) => JSON.parse(message).id === id

    /** Open a socket on the gated route, run one prompt turn, and return its response. */
    const runTurn = async (database: IsolatedTestDb['db'], logger?: Pick<Logger, 'debug' | 'error'>) => {
      const gated = await startGatedHaystack(database, { deps: usageTurnDeps(), logger })
      cleanups.push(gated.stop)
      const client = await openGatedClient(gated.url)
      cleanups.push(async () => client.close())
      gated.releaseAuth()
      const created = nextMessage(client, isResponseTo(1))
      client.send(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/', mcpServers: [] } }),
      )
      await created
      const turn = nextMessage(client, isResponseTo(2))
      client.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/prompt',
          params: { sessionId: 'ses-usage', prompt: [{ type: 'text', text: 'Hi' }] },
        }),
      )
      return { client, response: JSON.parse(await turn) }
    }

    const usageRows = () => iso.db.select().from(inferenceUsage).where(eq(inferenceUsage.userId, gatedUserId))

    // The commit has no event to wait on, so poll for it, as the proxy WebSocket suite does for its own late effects.
    const waitForUsageRow = async () => {
      const deadline = Date.now() + 2_000
      while ((await usageRows()).length === 0 && Date.now() < deadline) {
        await Bun.sleep(5)
      }
    }

    /** `iso.db` with a count of the price lookups, the first thing the ledger does for a turn. */
    const countPriceLookups = () => {
      const lookups = { count: 0 }
      const database: IsolatedTestDb['db'] = Object.create(iso.db, {
        select: {
          value: (...args: Parameters<typeof iso.db.select>) => {
            lookups.count++
            return iso.db.select(...args)
          },
        },
      })
      return { database, lookups }
    }

    /**
     * Make the route read `status` as Bun's answer to the turn's result frame, which still goes out, and call
     * `atResult` as that frame is sent: the route's own code after the send has not run yet.
     */
    const forceResultSendStatus = (status: number, atResult: () => void) => {
      const send = ElysiaWS.prototype.send
      spyOn(ElysiaWS.prototype, 'send').mockImplementation(function (this: ElysiaWS, data, compress) {
        const answer = send.call(this, data, compress)
        if (!String(data).includes('"stopReason"')) {
          return answer
        }
        atResult()
        return status
      })
    }

    afterEach(async () => {
      await iso.db.delete(inferenceUsage).where(eq(inferenceUsage.userId, gatedUserId))
    })

    it('records the turn as an agent row for the member', async () => {
      const { response } = await runTurn(iso.db)
      expect(response.result.usage).toEqual({
        inputTokens: 3725,
        outputTokens: 29,
        totalTokens: 3754,
        cachedReadTokens: 0,
      })
      await waitForUsageRow()
      expect(await usageRows()).toEqual([
        expect.objectContaining({
          userId: gatedUserId,
          provider: 'agent',
          model: 'rag',
          promptTokens: 3725,
          completionTokens: 29,
          totalTokens: 3754,
        }),
      ])
    })

    it('does not record a result that Bun dropped', async () => {
      const { database, lookups } = countPriceLookups()
      const atResult = Promise.withResolvers<number>()
      forceResultSendStatus(0, () => atResult.resolve(lookups.count))
      await runTurn(database)
      // This resumes after the route's code that follows the send, so a lookup it started would show here.
      expect(lookups.count).toBe(await atResult.promise)
      expect(await usageRows()).toEqual([])
    })

    it('records a result that Bun queued under backpressure', async () => {
      const { database, lookups } = countPriceLookups()
      const atResult = Promise.withResolvers<number>()
      forceResultSendStatus(-1, () => atResult.resolve(lookups.count))
      await runTurn(database)
      expect(lookups.count).toBe((await atResult.promise) + 1)
      await waitForUsageRow()
      expect(await usageRows()).toHaveLength(1)
    })

    it('answers the client while the write is pending, logs a failed write without detail, and keeps the socket open', async () => {
      const writeStarted = Promise.withResolvers<void>()
      const write = Promise.withResolvers<never>()
      const held: IsolatedTestDb['db'] = Object.create(iso.db, {
        insert: {
          value: () => ({
            values: () => ({
              onConflictDoUpdate: () => ({
                returning: () => {
                  writeStarted.resolve()
                  return write.promise
                },
              }),
            }),
          }),
        },
      })
      const logged = Promise.withResolvers<unknown[]>()
      const logger = { debug: () => {}, error: (...entry: unknown[]) => logged.resolve(entry) }

      // The client has its result while the write is still held, so the send does not wait for the database.
      const { client, response } = await runTurn(held, logger)
      expect(response.result.usage).toBeDefined()
      await writeStarted.promise
      write.reject(new Error('database down'))

      expect(await logged.promise).toEqual([
        { event: 'haystack_usage_record_failed', errorName: 'Error' },
        'haystack usage not recorded',
      ])
      const reply = nextMessage(client, isResponseTo(3))
      client.send(initializeFrame(3))
      expect(JSON.parse(await reply).result).toBeDefined()
      expect(await usageRows()).toEqual([])
    }, 15000)
  })

  it('closes 4001 when the ?pipeline= slug names no imported pipeline', async () => {
    const handle = await createTestApp({ database: iso.db })
    const port = await startApp(handle.app as unknown as RunningApp)
    cleanups.push(async () => {
      await stopApp(handle.app as unknown as RunningApp)
      await handle.cleanup()
    })

    // `rag` is imported in beforeAll; `nope` is not — the route should reject
    // even with a valid bearer.
    const client = new WebSocket(
      `ws://127.0.0.1:${port}/v1/haystack/ws?pipeline=nope`,
      bearerProtocols(handle.bearerToken),
    )
    const term = await observeWsTermination(client)
    expect([4001, 1006]).toContain(term.code)
  })
})
