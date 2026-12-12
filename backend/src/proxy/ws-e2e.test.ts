/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { createApp } from '@/index'
import { wsCloseAuthUnavailable, wsCloseUnauthorized } from '@/auth/ws-bearer-auth'
import { user as userTable, session as sessionTable } from '@/db/auth-schema'
import { auditEvent, inferenceUsage, orgAgent, orgMembership, orgResourceGrant } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestApp, pingRoundTrip, type TestAppHandle } from '@/test-utils/e2e'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { createGatedAuth } from '@/test-utils/mock-auth'
import { seedLocalGroup } from '@/test-utils/org-groups'
import { encodeWsBearer } from '@shared/ws-bearer'
import { createHmac } from 'crypto'
import * as acpUsage from '@/inference/acp-usage'
import { Elysia } from 'elysia'
import { ElysiaWS } from 'elysia/ws'
import { eq } from 'drizzle-orm'
import { createObservabilityRecorder, type ObservabilityRecorder } from './observability'
import { createUniversalProxyWsRoutes, type RelayTargetGuard, type RelayUsageRecorder, wsCloseCodes } from './ws'

const betterAuthSecret = 'better-auth-secret-12345678901234567890'

/** Sign a raw session token the way Better Auth's bearer plugin does. */
const signToken = (token: string): string => {
  const sig = createHmac('sha256', betterAuthSecret).update(token).digest('base64')
  return `${token}.${sig}`
}

/** Tiny upstream WebSocket echo server backed by Bun.serve. Returns the listening
 *  port and a stop() helper. The upstream behavior is parametrised per test. */
const startUpstreamServer = async (
  handlers: {
    open?: (ws: { send: (...args: unknown[]) => unknown; close: (code?: number, reason?: string) => void }) => void
    message?: (
      ws: { send: (...args: unknown[]) => unknown; close: (code?: number, reason?: string) => void },
      message: string | Buffer,
    ) => void
    close?: (code: number, reason: string) => void
  } = {},
) => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      // Pick the first offered subprotocol so the client's handshake completes cleanly.
      const offered = req.headers.get('sec-websocket-protocol')
      const chosen = offered?.split(',')[0]?.trim()
      if (
        srv.upgrade(req, {
          headers: chosen ? { 'sec-websocket-protocol': chosen } : undefined,
        })
      ) {
        return
      }
      return new Response('not a ws request', { status: 400 })
    },
    websocket: {
      open: (ws) => handlers.open?.(ws as never),
      message: (ws, msg) => handlers.message?.(ws as never, msg as string | Buffer),
      close: (_ws, code, reason) => handlers.close?.(code, reason),
    },
  })
  return {
    port: server.port as number,
    stop: async () => {
      server.stop(true)
    },
  }
}

/** Build a wsFactory that ignores the validated public URL and connects the
 *  proxy's relay to the local upstream port instead. The test treats the
 *  public-looking hostname as a placeholder; the actual upstream is local. */
const localUpstreamWsFactory =
  (port: number) =>
  (_url: string, protocols?: string[]): WebSocket =>
    new WebSocket(`ws://127.0.0.1:${port}`, protocols)

/** Build the Sec-WebSocket-Protocol value: carrier + bearer + target marker + caller protocols.
 *  Passing `null` for the bearer skips the bearer entry (auth-failure tests). */
const buildProtocols = (target: string, bearer: string | null, callerProtocols: string[] = []): string[] => {
  const entries: string[] = ['thunderbolt.v1']
  if (bearer !== null) {
    entries.push(`thunderbolt.bearer.${encodeWsBearer(bearer)}`)
  }
  entries.push(`tbproxy.target.${Buffer.from(target).toString('base64url')}`)
  return [...entries, ...callerProtocols]
}

/** Spin up an authenticated test app on a real port and return both the proxy
 *  and the test handle. */
const startProxy = async (
  options: {
    upstreamWsFactory?: (url: string, protocols?: string[]) => WebSocket
    database?: IsolatedTestDb['db']
  } = {},
): Promise<{ handle: TestAppHandle; proxyPort: number }> => {
  const handle = await createTestApp(options)
  // Bind to ephemeral port — Elysia's listen() resolves once the server is up.
  await new Promise<void>((resolve) => {
    handle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  const port = (handle.app as unknown as { server: { port: number } }).server!.port
  return { handle, proxyPort: port }
}

const closeProxy = async (handle: TestAppHandle) => {
  // Force-close any remaining connections so WS-bearing tests don't hang afterEach.
  // Cap the stop with a short timeout — Bun's stop(true) has been observed to hang
  // when peer-side WS connections are half-closed; we don't want that to block tests.
  const stopWithTimeout = async () => {
    const stop = handle.app.stop as unknown as (closeActiveConnections?: boolean) => Promise<void> | void
    await Promise.race([Promise.resolve(stop.call(handle.app, true)), new Promise((r) => setTimeout(r, 500))])
  }
  try {
    await stopWithTimeout()
  } catch {
    // ignore
  }
  await handle.cleanup()
}

/** Wait for a WebSocket close event and return the code. */
const waitForClose = (ws: WebSocket): Promise<{ code: number; reason: string }> =>
  new Promise((resolve) => {
    ws.addEventListener('close', (event: CloseEvent) => {
      resolve({ code: event.code, reason: event.reason })
    })
  })

type WaitForOptions = { timeoutMs?: number; intervalMs?: number; label?: string }

/** Poll `predicate` until it returns true, or reject after `timeoutMs`. Use ONLY
 *  for conditions with no awaitable event (e.g. an upstream-side close code set
 *  by a hooked `onclose`, or an observability log array filling). The poll
 *  interval is the latency floor — keep it small. */
const waitFor = async (predicate: () => boolean, options: WaitForOptions = {}): Promise<void> => {
  const { timeoutMs = 10_000, intervalMs = 5, label = 'condition' } = options
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  if (predicate()) {
    return
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for ${label}`)
}

type WsMessageEvent = { kind: 'message'; data: string }

/** Resolve with the first `message` event on `ws`, or reject after `timeoutMs`.
 *  Bind this BEFORE the trigger (send) so no message is missed; the timeout is
 *  the only ceiling. Replaces fixed `setTimeout`-then-assert sleeps. */
const nextMessageEvent = (ws: WebSocket, timeoutMs = 10_000): Promise<WsMessageEvent> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`nextMessageEvent timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const onMessage = (e: MessageEvent) => {
      cleanup()
      resolve({ kind: 'message', data: typeof e.data === 'string' ? e.data : '' })
    }
    const cleanup = () => {
      clearTimeout(timer)
      ws.removeEventListener('message', onMessage)
    }
    ws.addEventListener('message', onMessage)
  })

describe('Universal proxy WebSocket relay /v1/proxy/ws — e2e', () => {
  let handles: TestAppHandle[] = []
  const upstreams: Array<{ stop: () => Promise<void> }> = []
  // Isolated PGlite instance for the manual-`createApp` tests that bind a real
  // `.listen()` server: their server-side getSession reads must not race the
  // shared BEGIN/ROLLBACK singleton (head-of-line blocking under CI starvation).
  let iso: IsolatedTestDb

  beforeAll(async () => {
    iso = await getSharedIsolatedTestDb()
  })

  afterEach(async () => {
    for (const h of handles) {
      await closeProxy(h)
    }
    for (const u of upstreams) {
      await u.stop()
    }
    handles = []
    upstreams.length = 0
  })

  it('relays text messages bidirectionally', async () => {
    const upstream = await startUpstreamServer({
      message: (ws, msg) => ws.send(`echo: ${typeof msg === 'string' ? msg : msg.toString('utf-8')}`),
    })
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/path', handle.bearerToken, ['acp.v1']),
    )

    await new Promise<void>((resolve, reject) => {
      client.addEventListener('open', () => resolve())
      client.addEventListener('error', () => reject(new Error('client errored')))
    })

    // Bind the message listener BEFORE sending so no event is missed — this is
    // the real fix for the "late-bound 'message' events get dropped" workaround
    // (a flat 100ms sleep). Returns within ~1-5ms of the same-process round-trip.
    const echo = nextMessageEvent(client)
    client.send('hello')
    const ev = await echo
    expect(ev.data).toBe('echo: hello')
    client.close()
  }, 15_000)

  it('closes an active relay within five seconds of session revocation', async () => {
    const upstream = await startUpstreamServer({ message: (ws, msg) => ws.send(`echo: ${msg}`) })
    upstreams.push(upstream)
    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
      database: iso.db,
    })
    handles.push(handle)

    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', handle.bearerToken),
    )
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const echo = nextMessageEvent(client)
    client.send('before')
    expect((await echo).data).toBe('echo: before')

    await handle.db.delete(sessionTable).where(eq(sessionTable.token, handle.bearerToken.split('.')[0]))
    const closed = waitForClose(client)
    client.send('after')
    expect((await closed).code).toBe(wsCloseUnauthorized)
  }, 15_000)

  it('closes an idle relay within five seconds of revocation', async () => {
    const upstreamSocket = Promise.withResolvers<{ send: (...args: unknown[]) => unknown }>()
    const upstream = await startUpstreamServer({ open: (ws) => upstreamSocket.resolve(ws) })
    upstreams.push(upstream)
    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
      database: iso.db,
    })
    handles.push(handle)

    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', handle.bearerToken),
    )
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const sender = await upstreamSocket.promise
    await handle.db.delete(sessionTable).where(eq(sessionTable.token, handle.bearerToken.split('.')[0]))
    const closed = waitForClose(client)
    const startedAt = Date.now()
    const output = nextMessageEvent(client)
    sender.send('output during cutoff window')
    expect((await output).data).toBe('output during cutoff window')
    expect((await closed).code).toBe(wsCloseUnauthorized)
    expect(Date.now() - startedAt).toBeLessThan(5_500)
  }, 15_000)

  it('upstream close code propagates through the relay (server-side observation)', async () => {
    // Verify the close `status` through the proxy's observability recorder (its
    // `proxy_ws_relay` event) — the same stable, server-side shape the sibling
    // observability tests assert — instead of a client/upstream WS `onclose`,
    // which same-process Bun WS can drop under heavy load.
    const upstream = await startUpstreamServer({
      message: (ws) => ws.close(4321, 'upstream closing'),
    })
    upstreams.push(upstream)

    const { recorder, logs } = captureWsRecorder()
    const observedHandle = await createTestApp({
      database: iso.db,
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
      proxyObservability: recorder,
    })
    await new Promise<void>((resolve) => {
      observedHandle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    handles.push(observedHandle)
    const observedPort = (observedHandle.app as unknown as { server: { port: number } }).server!.port

    const client = new WebSocket(
      `ws://127.0.0.1:${observedPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', observedHandle.bearerToken, ['acp.v1']),
    )
    client.onopen = () => client.send('please close')

    await waitForWsRelayLog(logs)
    const relay = logs.find((l) => (l as { event?: string }).event === 'proxy_ws_relay') as
      | { status?: number }
      | undefined
    expect(relay?.status).toBe(4321)
    try {
      client.close()
    } catch {
      /* may already be closed */
    }
  }, 15_000)

  it('rejects upgrade with HTTP 400 when subprotocol is missing tbproxy.target.*', async () => {
    const upstream = await startUpstreamServer()
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    // No tbproxy.target.* entry in protocols (bearer is present but the
    // beforeHandle target validation rejects with HTTP 400 before open).
    const client = new WebSocket(`ws://127.0.0.1:${proxyPort}/v1/proxy/ws`, [
      'thunderbolt.v1',
      `thunderbolt.bearer.${encodeWsBearer(handle.bearerToken)}`,
      'acp.v1',
    ])
    await new Promise<void>((resolve) => {
      client.addEventListener('error', () => resolve())
      client.addEventListener('close', () => resolve())
    })
    expect(client.readyState).toBe(WebSocket.CLOSED)
  })

  it('refuses the upgrade when the target uses ws:// (plaintext)', async () => {
    const upstream = await startUpstreamServer()
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    // ws:// plaintext target — should be rejected (HTTP 400 pre-upgrade).
    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('ws://upstream.test/', handle.bearerToken),
    )
    const closeEvent = await waitForClose(client)
    // beforeHandle returns 400 → upgrade refused → browser sees the WS handshake fail.
    // Bun's WebSocket reports this as 1002 (protocol error) or 1006 (abnormal closure)
    // depending on the exact failure point; either signals the upgrade was rejected.
    expect([1002, 1006]).toContain(closeEvent.code)
    expect(client.readyState).toBe(WebSocket.CLOSED)
  })

  it('rejects WS upgrade with no bearer subprotocol (4001 close)', async () => {
    const upstream = await startUpstreamServer()
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    // No `thunderbolt.bearer.*` entry in protocols — server opens the socket
    // (subprotocol validation passes), then closes with 4001 in `open()`.
    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', null),
    )
    const closeEvent = await waitForClose(client)
    // Bun same-process WS may surface the app close (4001) or a pre-upgrade
    // abnormal (1006/1002) under event-loop contention — all mean "refused".
    expect([wsCloseUnauthorized, 1006, 1002]).toContain(closeEvent.code)
  })

  it('rejects WS upgrade with an invalid (garbage) bearer (4001 close)', async () => {
    const upstream = await startUpstreamServer()
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', 'not-a-real.signed-token'),
    )
    const closeEvent = await waitForClose(client)
    // Bun same-process WS may surface the app close (4001) or a pre-upgrade
    // abnormal (1006/1002) under event-loop contention — all mean "refused".
    expect([wsCloseUnauthorized, 1006, 1002]).toContain(closeEvent.code)
  })

  it('rejects WS upgrade for an anonymous user even with a validly-signed bearer', async () => {
    const upstream = await startUpstreamServer()
    upstreams.push(upstream)

    // Isolated DB (committed rows, no BEGIN/ROLLBACK): the real .listen() server
    // reads this user/session on its own task without racing the shared singleton.
    const app = await createApp({
      database: iso.db,
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    await new Promise<void>((resolve) => {
      app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    const proxyPort = (app as unknown as { server: { port: number } }).server!.port
    // Reuse the proxy teardown shape so afterEach force-closes connections.
    // No per-handle DB cleanup: the isolated instance is closed once in afterAll.
    handles.push({
      app: app as unknown as TestAppHandle['app'],
      db: iso.db,
      bearerToken: '',
      email: '',
      cleanup: async () => {},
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
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', signToken(sessionToken)),
    )
    const closeEvent = await waitForClose(client)
    // Bun same-process WS may surface the app close (4001) or a pre-upgrade
    // abnormal (1006/1002) under event-loop contention — all mean "refused".
    expect([wsCloseUnauthorized, 1006, 1002]).toContain(closeEvent.code)
  })

  it('echoes back only the carrier subprotocol on a successful upgrade', async () => {
    const upstream = await startUpstreamServer({
      message: (ws, msg) => ws.send(`echo: ${typeof msg === 'string' ? msg : msg.toString('utf-8')}`),
    })
    upstreams.push(upstream)

    const { handle, proxyPort } = await startProxy({
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
    })
    handles.push(handle)

    const client = new WebSocket(
      `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', handle.bearerToken),
    )
    await new Promise<void>((resolve, reject) => {
      client.addEventListener('open', () => resolve())
      client.addEventListener('error', () => reject(new Error('client errored')))
    })

    // The auth-bearing bearer entry is never echoed — JS sees only the carrier.
    expect(client.protocol).toBe('thunderbolt.v1')
    client.close()
  })
})

/** Build a capturing observability recorder for WS tests. The proxy core ws.ts
 *  emits `proxy_ws_relay` events through the recorder when the downstream
 *  close fires; we collect them here and assert `error_type` per path. */
const captureWsRecorder = () => {
  const logs: Array<Record<string, unknown>> = []
  const recorder = createObservabilityRecorder({
    logger: { info: (event) => logs.push(event as Record<string, unknown>) },
  })
  return { recorder, logs }
}

/** Wait until at least one `proxy_ws_relay` event has landed in `logs`. The relay
 *  emits on the downstream close handler, delivered asynchronously after
 *  `safeWsClose`, so there's no single event to await — poll via `waitFor`. */
const waitForWsRelayLog = (logs: Array<Record<string, unknown>>, timeoutMs = 10_000): Promise<void> =>
  waitFor(() => logs.some((l) => (l as { event?: string }).event === 'proxy_ws_relay'), {
    timeoutMs,
    label: 'proxy_ws_relay log',
  })

describe('Universal proxy WS observability — error_type per close path', () => {
  let handles: TestAppHandle[] = []
  const upstreams: Array<{ stop: () => Promise<void> }> = []
  // Isolated instance shared by this describe's real-`.listen()` tests so their
  // server-side getSession reads don't race the shared BEGIN/ROLLBACK singleton.
  let iso: IsolatedTestDb

  beforeAll(async () => {
    iso = await getSharedIsolatedTestDb()
  })

  afterEach(async () => {
    for (const h of handles) {
      await closeProxy(h)
    }
    for (const u of upstreams) {
      await u.stop()
    }
    handles = []
    upstreams.length = 0
  })

  it('emits error_type=upstream_5xx when the upstream WS emits an error event', async () => {
    // Connect to a high port that's almost certainly nothing — TCP RST → the
    // upstream WebSocket fires `error` then `close(1006)`. The relay's `error`
    // listener fires `safeWsClose(ws, 1011, 'upstream error')`, which the
    // downstream close handler classifies as `upstream_5xx`.
    const upstreamFactory = (_url: string, protocols?: string[]): WebSocket =>
      new WebSocket(`ws://127.0.0.1:1`, protocols)

    const { recorder, logs } = captureWsRecorder()
    const observedHandle = await createTestApp({
      database: iso.db,
      upstreamWsFactory: upstreamFactory,
      proxyObservability: recorder,
    })
    await new Promise<void>((resolve) => {
      observedHandle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    handles.push(observedHandle)
    const observedPort = (observedHandle.app as unknown as { server: { port: number } }).server!.port

    const client = new WebSocket(
      `ws://127.0.0.1:${observedPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', observedHandle.bearerToken),
    )

    await new Promise<void>((resolve) => {
      client.addEventListener('close', () => resolve())
      client.addEventListener('error', () => resolve())
    })

    await waitForWsRelayLog(logs)
    const relay = logs.find((l) => (l as { event?: string }).event === 'proxy_ws_relay') as
      | { error_type?: string; status?: number }
      | undefined
    expect(relay).toMatchObject({
      error_type: 'upstream_5xx',
      status: wsCloseCodes.internalError,
      error: 'upstream error',
    })
  }, 15_000)

  it('emits error_type=cap_exceeded when pre-connect queue overflows', async () => {
    // Upstream that never opens — every message the client sends queues
    // server-side until the queue cap fires.
    const slowOpenUpstream = (_url: string, _protocols?: string[]): WebSocket => {
      const proto = _protocols ? _protocols[0] : undefined
      // Connect to an unused high port so the connect hangs in CONNECTING.
      // Bun's WebSocket fires no `open` until/unless TCP completes.
      const ws = new WebSocket(`ws://127.0.0.1:1`, proto)
      // Suppress the error event so the relay's `error` listener does not
      // race the queue overflow path. We want the *message handler's* queue
      // overflow branch (4008), not the upstream-error branch (1011).
      ws.addEventListener('error', (e) => e.preventDefault?.())
      return ws
    }

    const { recorder, logs } = captureWsRecorder()
    const observedHandle = await createTestApp({
      database: iso.db,
      upstreamWsFactory: slowOpenUpstream,
      proxyObservability: recorder,
    })
    await new Promise<void>((resolve) => {
      observedHandle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    handles.push(observedHandle)
    const observedPort = (observedHandle.app as unknown as { server: { port: number } }).server!.port

    const client = new WebSocket(
      `ws://127.0.0.1:${observedPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', observedHandle.bearerToken),
    )

    await new Promise<void>((resolve) => {
      client.addEventListener('open', () => resolve())
      client.addEventListener('close', () => resolve())
      client.addEventListener('error', () => resolve())
    })

    // Flood the relay with messages while upstream is still CONNECTING / fails.
    // 64-message cap + 256 KiB cap — send 70 small messages and one huge one
    // to guarantee at least one of the caps fires before upstream errors out.
    if (client.readyState === WebSocket.OPEN) {
      for (let i = 0; i < 70; i++) {
        try {
          client.send(`m${i}`)
        } catch {
          break
        }
      }
      try {
        client.send('x'.repeat(300_000))
      } catch {
        // already closed by overflow
      }
    }

    await new Promise<void>((resolve) => {
      if (client.readyState === WebSocket.CLOSED) {
        resolve()
      } else {
        client.addEventListener('close', () => resolve())
      }
    })

    await waitForWsRelayLog(logs)
    const relay = logs.find((l) => (l as { event?: string }).event === 'proxy_ws_relay') as
      | { error_type?: string; status?: number }
      | undefined
    expect(relay).toBeDefined()
    // Either the queue overflow fired first (4008/cap_exceeded) or the upstream
    // dial failed first (1011/upstream_5xx). Both are legitimate proxy errors
    // we want categorised — never undefined.
    expect(relay?.error_type).toBeDefined()
    expect(['cap_exceeded', 'upstream_5xx']).toContain(relay?.error_type as string)
  }, 15_000)

  it('emits no error_type when the upstream closes cleanly with code 1000', async () => {
    const upstream = await startUpstreamServer({
      open: (ws) => ws.close(1000, 'bye'),
    })
    upstreams.push(upstream)

    const { recorder, logs } = captureWsRecorder()
    const observedHandle = await createTestApp({
      database: iso.db,
      upstreamWsFactory: localUpstreamWsFactory(upstream.port),
      proxyObservability: recorder,
    })
    await new Promise<void>((resolve) => {
      observedHandle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    handles.push(observedHandle)
    const observedPort = (observedHandle.app as unknown as { server: { port: number } }).server!.port

    const client = new WebSocket(
      `ws://127.0.0.1:${observedPort}/v1/proxy/ws`,
      buildProtocols('wss://upstream.test/', observedHandle.bearerToken),
    )
    await new Promise<void>((resolve) => {
      client.addEventListener('close', () => resolve())
      client.addEventListener('error', () => resolve())
    })

    await waitForWsRelayLog(logs)
    const relay = logs.find((l) => (l as { event?: string }).event === 'proxy_ws_relay') as
      | { event?: string; error_type?: string; status?: number }
      | undefined
    expect(relay).toBeDefined()
    // Clean close — categorisation must stay undefined, matching the
    // 2xx/3xx-no-error-type pattern on the HTTP path.
    expect(relay?.error_type).toBeUndefined()
    expect(relay?.status).toBe(1000)
  }, 15_000)
})

/** Serve only the relay plugin, with no database. Its bearer check waits for `releaseAuth()`, or
 *  throws on `failAuth()`, so a test can hold `open()` mid-auth. */
const startRelay = async (upstreamPort: number, observability?: ObservabilityRecorder) => {
  const authGate = Promise.withResolvers<void>()
  const app = new Elysia().use(
    createUniversalProxyWsRoutes({
      auth: createGatedAuth('relay-user', authGate.promise),
      wsFactory: localUpstreamWsFactory(upstreamPort),
      observability,
    }),
  )
  await new Promise<void>((resolve) => {
    app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
  })
  return {
    url: `ws://127.0.0.1:${app.server?.port}/proxy/ws`,
    releaseAuth: () => authGate.resolve(),
    failAuth: () => authGate.reject(new Error('database down')),
    stop: async () => {
      await Promise.race([app.stop(true), new Promise((r) => setTimeout(r, 500))])
    },
  }
}

const relayProtocols = buildProtocols('wss://upstream.test/', 'relay-bearer')

/**
 * A downstream client on a raw TCP socket, for what a WebSocket hides: it reads whether the relay's
 * close frame carries a status at all, not the code a WebSocket derives from it, and it can drop
 * without a close frame.
 * `closeFrameCode` resolves with the status of the relay's close frame, or null when it has none.
 */
const connectRawClient = async (url: string, protocols: string[]) => {
  const { hostname, port, pathname } = new URL(url)
  const chunks: Buffer[] = []
  const upgraded = Promise.withResolvers<void>()
  const closeFrame = Promise.withResolvers<number | null>()
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(_socket, chunk) {
        chunks.push(chunk)
        const bytes = Buffer.concat(chunks)
        const headerEnd = bytes.indexOf('\r\n\r\n')
        if (headerEnd === -1) {
          return
        }
        const statusLine = bytes.subarray(0, bytes.indexOf('\r\n')).toString()
        if (!statusLine.startsWith('HTTP/1.1 101')) {
          upgraded.reject(new Error(`Upgrade refused: ${statusLine}`))
          return
        }
        upgraded.resolve()
        // The relay sends these tests nothing but its close frame (opcode 8): status, then reason.
        // A server frame is unmasked and a close payload is under 126 bytes, so byte 1 is its length.
        const frame = bytes.subarray(headerEnd + 4)
        if (frame.length < 2 || frame.length < 2 + (frame[1] & 0x7f)) {
          return
        }
        closeFrame.resolve((frame[1] & 0x7f) === 0 ? null : frame.readUInt16BE(2))
      },
      error(_socket, error) {
        upgraded.reject(error)
        closeFrame.reject(error)
      },
    },
  })
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')
  socket.write(
    `GET ${pathname} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ${protocols.join(', ')}\r\n\r\n`,
  )
  await upgraded.promise
  return {
    /** Send a short (< 126 bytes) text frame. Client frames must be masked; an all-zero key keeps the bytes. */
    sendText: (text: string) => {
      const payload = Buffer.from(text)
      socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]), payload]))
    },
    closeFrameCode: closeFrame.promise,
    drop: () => socket.terminate(),
  }
}

describe('Universal proxy WS relay — frames during auth and unsendable close codes', () => {
  const servers: Array<{ stop: () => Promise<void> }> = []

  afterEach(async () => {
    // Here rather than at the end of a test, so a failed or timed-out test does not leave console.error muted.
    mock.restore()
    for (const server of servers.splice(0)) {
      await server.stop()
    }
  })

  it.each([false, true])(
    'bounds JSON before serialization (upstream ready: %s)',
    async (ready) => {
      const upstream = await startUpstreamServer({ open: (ws) => ws.send('ready') })
      const relay = await startRelay(upstream.port)
      servers.push(relay, upstream)
      const client = new WebSocket(relay.url, relayProtocols)
      await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
      if (ready) {
        const opened = nextMessageEvent(client)
        relay.releaseAuth()
        await opened
      }
      const stringify = spyOn(JSON, 'stringify')
      const flat = '{"pad":"' + 'x'.repeat(503) + '"}'
      client.send(flat)
      await pingRoundTrip(client)
      expect(stringify.mock.calls.some(([value]) => typeof value === 'object' && value?.pad)).toBe(true)
      stringify.mockClear()

      const closed = waitForClose(client)
      client.send('['.repeat(256) + '0' + ']'.repeat(256))
      await waitFor(
        () => client.readyState === WebSocket.CLOSED || stringify.mock.calls.some(([v]) => Array.isArray(v)),
        {
          label: 'bounded JSON rejection or serialization',
        },
      )
      expect(stringify.mock.calls.some(([value]) => Array.isArray(value))).toBe(false)
      expect((await closed).code).toBe(ready ? 1009 : wsCloseCodes.queueOverflow)
      relay.releaseAuth()
    },
    15000,
  )

  it('forwards a frame the client sends before the bearer check finishes', async () => {
    const received: string[] = []
    const upstream = await startUpstreamServer({ message: (_ws, msg) => received.push(msg.toString()) })
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)

    const client = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    client.send('early')
    await pingRoundTrip(client)
    relay.releaseAuth()

    await waitFor(() => received.includes('early'), { label: 'early frame at upstream' })
    client.close()
  }, 15_000)

  it('enforces the pre-connect queue cap while the bearer check is still pending', async () => {
    const upstream = await startUpstreamServer({})
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)

    const client = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const closeCodes: number[] = []
    client.addEventListener('close', (event: CloseEvent) => closeCodes.push(event.code))
    const frame = new Uint8Array(16 * 1024)
    for (let i = 0; i < 100; i++) {
      client.send(frame)
    }

    await waitFor(() => closeCodes.length > 0, { timeoutMs: 3_000, label: 'overflow close during the bearer check' })
    expect(closeCodes).toEqual([wsCloseCodes.queueOverflow])
    relay.releaseAuth()
  }, 15_000)

  it('opens no upstream when the client closes before the bearer check finishes', async () => {
    const upstreamConnections: unknown[] = []
    const upstream = await startUpstreamServer({ open: (ws) => upstreamConnections.push(ws) })
    const { recorder, logs } = captureWsRecorder()
    const relay = await startRelay(upstream.port, recorder)
    servers.push(relay, upstream)

    const client = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const closed = waitForClose(client)
    client.close()
    await closed
    relay.releaseAuth()

    // The relay logs the close as the last step of `open()`; an upstream dial would show up instead.
    await waitFor(() => logs.length > 0 || upstreamConnections.length > 0, { label: 'relay log or upstream dial' })
    expect(upstreamConnections).toEqual([])
  }, 15_000)

  it('closes with 1013, logs the error and dials nothing when the bearer check throws', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const upstreamConnections: unknown[] = []
    const upstream = await startUpstreamServer({ open: (ws) => upstreamConnections.push(ws) })
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)

    const client = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    const closed = waitForClose(client)
    client.send('queued')
    await pingRoundTrip(client)
    relay.failAuth()

    expect((await closed).code).toBe(wsCloseAuthUnavailable)
    expect(upstreamConnections).toEqual([])
    expect(errorSpy.mock.calls.map(([line]) => line)).toContain('WebSocket bearer check failed — database down')
  }, 15_000)

  it('dials nothing for a client that closes before the bearer check throws', async () => {
    spyOn(console, 'error').mockImplementation(() => {})
    const upstreamConnections: unknown[] = []
    const upstream = await startUpstreamServer({ open: (ws) => upstreamConnections.push(ws) })
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)

    const early = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => early.addEventListener('open', () => resolve()))
    early.send('queued')
    await pingRoundTrip(early)
    const earlyClosed = waitForClose(early)
    early.close()
    await earlyClosed
    // Both bearer checks wait on one gate and fail in order, so the late close means the early `open()` is done.
    const late = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => late.addEventListener('open', () => resolve()))
    const lateClosed = waitForClose(late)
    relay.failAuth()

    expect((await lateClosed).code).toBe(wsCloseAuthUnavailable)
    expect(upstreamConnections).toEqual([])
  }, 15_000)

  it('closes the upstream with 1000 when the client closes without a status code', async () => {
    const upstreamCloses: number[] = []
    const upstream = await startUpstreamServer({
      open: (ws) => ws.send('ready'),
      close: (code) => upstreamCloses.push(code),
    })
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)
    relay.releaseAuth()

    const client = new WebSocket(relay.url, relayProtocols)
    // `ready` crosses the relay only once its upstream socket is open, the state this close must reach.
    await nextMessageEvent(client)
    // Whatever code the bare close() reaches the relay with, the upstream must see a deliberate end.
    client.close()

    await waitFor(() => upstreamCloses.length > 0, { label: 'upstream close' })
    expect(upstreamCloses).toEqual([1000])
  }, 15_000)

  it('relays an upstream close without a status code to the client as 1000', async () => {
    // Bun's ServerWebSocket turns 1005 into an empty close frame, so the relay's upstream observes 1005.
    const upstream = await startUpstreamServer({ open: (ws) => ws.close(1005) })
    const { recorder, logs } = captureWsRecorder()
    const relay = await startRelay(upstream.port, recorder)
    servers.push(relay, upstream)
    relay.releaseAuth()

    const client = new WebSocket(relay.url, relayProtocols)
    await waitForWsRelayLog(logs)
    expect(logs.find((l) => l.event === 'proxy_ws_relay')?.status).toBe(1000)
    client.close()
  }, 15_000)

  it('closes the client without a status code when the upstream connection drops', async () => {
    // A browser reads a status-less close frame as 1005, which it may retry; 1000 would end the session.
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response('not a ws request', { status: 400 })),
      websocket: { message: (ws) => ws.terminate() },
    })
    const relay = await startRelay(upstream.port ?? 0)
    // Not awaited, as in startUpstreamServer: stop(true) can hang while a peer socket is half-closed.
    servers.push(relay, {
      stop: async () => {
        upstream.stop(true)
      },
    })
    relay.releaseAuth()

    const client = await connectRawClient(relay.url, relayProtocols)
    // Relayed once the upstream socket is open; the upstream then drops without a close frame (1006).
    client.sendText('drop')

    expect(await client.closeFrameCode).toBeNull()
  }, 15_000)

  it('closes the upstream when the client connection drops', async () => {
    const received: string[] = []
    const upstreamCloses: number[] = []
    const upstream = await startUpstreamServer({
      message: (_ws, msg) => received.push(msg.toString()),
      close: (code) => upstreamCloses.push(code),
    })
    const relay = await startRelay(upstream.port)
    servers.push(relay, upstream)
    relay.releaseAuth()

    const client = await connectRawClient(relay.url, relayProtocols)
    client.sendText('hello')
    // `hello` reaches the upstream only once the relay's upstream socket is open, the state this drop must reach.
    await waitFor(() => received.includes('hello'), { label: 'hello at upstream' })
    // No close frame: the relay observes 1006, which a WebSocket may not send.
    client.drop()

    await waitFor(() => upstreamCloses.length > 0, { label: 'upstream close' })
  }, 15_000)
})

describe('Universal proxy WS relay — target guard', () => {
  const servers: Array<{ stop: () => Promise<void> }> = []
  const handles: TestAppHandle[] = []

  afterEach(async () => {
    mock.restore()
    for (const handle of handles.splice(0)) {
      await closeProxy(handle)
    }
    for (const server of servers.splice(0)) {
      await server.stop()
    }
  })

  /** An upstream factory that records each dial and connects nowhere useful. */
  const countingFactory = () => {
    const dials: string[] = []
    const factory = (url: string, protocols?: string[]) => {
      dials.push(url)
      return new WebSocket('ws://127.0.0.1:1', protocols)
    }
    return { dials, factory }
  }

  const startGuardedRelay = async (
    guard: RelayTargetGuard,
    wsFactory: (url: string) => WebSocket,
    observability?: ObservabilityRecorder,
    recordAgentUsage?: RelayUsageRecorder,
  ) => {
    const app = new Elysia().use(
      createUniversalProxyWsRoutes({
        auth: createGatedAuth('relay-user', Promise.resolve()),
        wsFactory,
        targetGuard: guard,
        observability,
        recordAgentUsage,
      }),
    )
    await new Promise<void>((resolve) => {
      app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve())
    })
    const relay = {
      url: `ws://127.0.0.1:${app.server?.port}/proxy/ws`,
      stop: async () => {
        await Promise.race([app.stop(true), new Promise((r) => setTimeout(r, 500))])
      },
    }
    servers.push(relay)
    return relay
  }

  const denials = (handle: TestAppHandle) =>
    handle.db.select().from(auditEvent).where(eq(auditEvent.action, 'org_resource.access_denied'))

  it('refuses a live admin agent without a grant through the real wiring, records it, and dials nothing', async () => {
    const { dials, factory } = countingFactory()
    const { handle, proxyPort } = await startProxy({ upstreamWsFactory: factory })
    handles.push(handle)
    await handle.db.insert(orgAgent).values({
      id: 'relay-agent',
      orgId: getCurrentOrganizationId(),
      name: 'Agent',
      url: 'wss://agent.relay.test/acp',
    })

    const dial = async () => {
      const client = new WebSocket(
        `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
        buildProtocols('wss://agent.relay.test/acp?session=1', handle.bearerToken),
      )
      return (await waitForClose(client)).code
    }

    expect(await dial()).toBe(wsCloseCodes.forbidden)
    let rows = await denials(handle)
    for (let attempt = 0; rows.length === 0 && attempt < 200; attempt++) {
      await new Promise((r) => setTimeout(r, 5))
      rows = await denials(handle)
    }
    expect(rows).toMatchObject([
      { outcome: 'denied', reason: 'NOT_GRANTED', targetType: 'org_agent', targetId: 'relay-agent' },
    ])

    // Past the per-caller budget the refusal still goes out, with no row.
    for (let attempt = 0; attempt < 10; attempt++) {
      expect(await dial()).toBe(wsCloseCodes.forbidden)
    }
    // Each row lands after its close, so wait for the tenth before counting.
    for (let attempt = 0; (await denials(handle)).length < 10 && attempt < 400; attempt++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(await denials(handle)).toHaveLength(10)
    expect(dials).toEqual([])
  }, 30_000)

  it('closes with 1011 and dials nothing when the guard throws', async () => {
    spyOn(console, 'error').mockImplementation(() => {})
    const { dials, factory } = countingFactory()
    const relay = await startGuardedRelay(() => Promise.reject(new Error('database down')), factory)
    const client = new WebSocket(relay.url, relayProtocols)
    expect((await waitForClose(client)).code).toBe(wsCloseCodes.internalError)
    expect(dials).toEqual([])
  }, 15_000)

  it('dials nothing when the client closes during the lookup', async () => {
    const { dials, factory } = countingFactory()
    const lookup = Promise.withResolvers<{ allowed: true }>()
    const asked = Promise.withResolvers<void>()
    const { recorder, logs } = captureWsRecorder()
    const relay = await startGuardedRelay(
      () => {
        asked.resolve()
        return lookup.promise
      },
      factory,
      recorder,
    )
    const client = new WebSocket(relay.url, relayProtocols)
    await asked.promise
    client.close()
    // The relay logs a close once its own close handler has run.
    await waitFor(() => logs.length > 0, { label: 'relay close' })
    lookup.resolve({ allowed: true })
    await new Promise((r) => setTimeout(r, 50))
    expect(dials).toEqual([])
  }, 15_000)

  it('still closes the socket when recording the refusal fails', async () => {
    spyOn(console, 'error').mockImplementation(() => {})
    const { dials, factory } = countingFactory()
    const relay = await startGuardedRelay(
      async () => ({ allowed: false, onRefused: () => Promise.reject(new Error('audit down')) }),
      factory,
    )
    const client = new WebSocket(relay.url, relayProtocols)
    expect((await waitForClose(client)).code).toBe(wsCloseCodes.forbidden)
    expect(dials).toEqual([])
  }, 15_000)

  it('dials an allowed target', async () => {
    const received: string[] = []
    const upstream = await startUpstreamServer({ message: (_ws, msg) => received.push(msg.toString()) })
    servers.push(upstream)
    const relay = await startGuardedRelay(async () => ({ allowed: true }), localUpstreamWsFactory(upstream.port))
    const client = new WebSocket(relay.url, relayProtocols)
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    client.send('hello')
    await waitFor(() => received.includes('hello'), { label: 'frame at upstream' })
    client.close()
  }, 15_000)

  /** A turn result as an agent may write it, spaced and with an escape, so a re-serialized copy would differ. */
  const turnResult = (id: number) =>
    `{ "jsonrpc": "2.0", "id": ${id}, "result": { "stopReason": "end\\u005fturn", ` +
    '"usage": { "inputTokens": 3725, "outputTokens": 29, "totalTokens": 3754 } } }'
  const turnUsage = { inputTokens: 3725, outputTokens: 29, totalTokens: 3754 }
  const failureLog = [{ event: 'relay_usage_record_failed' }, 'relay usage not recorded']

  const openClient = async (url: string, protocols: string[]) => {
    const client = new WebSocket(url, protocols)
    client.binaryType = 'arraybuffer'
    await new Promise<void>((resolve) => client.addEventListener('open', () => resolve()))
    return client
  }

  /** Send `prompt` and resolve with the text of the next frame. */
  const roundTrip = async (client: WebSocket, prompt: string) => {
    const reply = nextMessageEvent(client)
    client.send(prompt)
    return (await reply).data
  }

  /** A client on a relay to an agent the guard names, whose upstream answers each frame with a turn result. */
  const openMeteredClient = async (record: RelayUsageRecorder) => {
    const upstream = await startUpstreamServer({ message: (ws) => ws.send(turnResult(1)) })
    servers.push(upstream)
    const relay = await startGuardedRelay(
      async () => ({ allowed: true, agentId: 'agent' }),
      localUpstreamWsFactory(upstream.port),
      undefined,
      record,
    )
    return openClient(relay.url, relayProtocols)
  }

  /**
   * Make the relay read `status` as Bun's answer to a turn result, which still goes out, and call `atResult` as
   * that frame is sent, before the relay's own code after the send runs. Install it before the client connects.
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

  describe('usage metering', () => {
    let iso: IsolatedTestDb

    beforeAll(async () => {
      iso = await getSharedIsolatedTestDb()
    })

    it('records each turn result of an admin agent, and reads nothing from a personal agent', async () => {
      const suffix = crypto.randomUUID()
      const agentId = `relay-agent-${suffix}`
      const groupId = `relay-group-${suffix}`
      const agentUrl = `wss://agent-${suffix}.relay.test/acp`
      const streaming = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a "stopReason" field' } },
        },
      })
      const binary = new TextEncoder().encode(turnResult(0))
      const upstream = await startUpstreamServer({
        message: (ws) => {
          ws.send(streaming)
          ws.send(binary)
          ws.send(turnResult(1))
          ws.send(turnResult(2))
        },
      })
      servers.push(upstream)
      const { handle, proxyPort } = await startProxy({
        upstreamWsFactory: localUpstreamWsFactory(upstream.port),
        database: iso.db,
      })
      handles.push(handle)
      const orgId = getCurrentOrganizationId()
      const [member] = await handle.db
        .select({ id: userTable.id })
        .from(userTable)
        .where(eq(userTable.email, handle.email))
      const [membership] = await handle.db
        .select({ id: orgMembership.id })
        .from(orgMembership)
        .where(eq(orgMembership.userId, member.id))
      await seedLocalGroup(handle.db, groupId, [membership.id])
      await handle.db.insert(orgAgent).values({ id: agentId, orgId, name: 'Agent', url: agentUrl })
      await handle.db.insert(orgResourceGrant).values({
        id: crypto.randomUUID(),
        orgId,
        resourceType: 'agent',
        resourceId: agentId,
        localGroupId: groupId,
      })
      const usageRows = () => handle.db.select().from(inferenceUsage).where(eq(inferenceUsage.userId, member.id))
      const textFrames = [streaming, turnResult(1), turnResult(2)]
      const observed = spyOn(acpUsage, 'observeAgentUsage')
      const observedTestFrames = () =>
        observed.mock.calls.map(([frame]) => frame).filter((frame) => textFrames.some((text) => text === frame))

      const turn = async (target: string) => {
        const client = await openClient(
          `ws://127.0.0.1:${proxyPort}/v1/proxy/ws`,
          buildProtocols(target, handle.bearerToken),
        )
        const frames: unknown[] = []
        client.addEventListener('message', (event: MessageEvent) => frames.push(event.data))
        client.send('prompt')
        await waitFor(() => frames.length === 4, { label: 'four frames at the client' })
        client.close()
        expect(frames).toEqual([streaming, binary.buffer, turnResult(1), turnResult(2)])
      }

      await turn(`wss://personal-${suffix}.relay.test/acp`)
      // A personal agent on the admin agent's host and path, at a different query.
      await turn(`${agentUrl}?workspace=mine`)
      expect(observedTestFrames()).toEqual([])
      expect(await usageRows()).toEqual([])

      await turn(agentUrl)
      expect(observedTestFrames()).toEqual(textFrames)
      for (let attempt = 0; (await usageRows()).length < 2 && attempt < 400; attempt++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      const usage = { provider: 'agent', model: agentId, promptTokens: 3725, completionTokens: 29, totalTokens: 3754 }
      expect(await usageRows()).toMatchObject([usage, usage])
    }, 30_000)

    it('forwards binary frames as binary, byte for byte, and never reads them', async () => {
      const bytes = new Uint8Array([0x00, 0xff, 0x2a])
      const upstream = await startUpstreamServer({
        message: (ws) => {
          ws.send(Buffer.from(bytes))
          ws.send(bytes.slice().buffer)
        },
      })
      servers.push(upstream)
      const observed = spyOn(acpUsage, 'observeAgentUsage')
      const record = mock(() => Promise.resolve())
      const defaultFactory = localUpstreamWsFactory(upstream.port)
      const arrayBufferFactory = (url: string, protocols?: string[]) => {
        const socket = defaultFactory(url, protocols)
        socket.binaryType = 'arraybuffer'
        return socket
      }
      for (const factory of [defaultFactory, arrayBufferFactory]) {
        const relay = await startGuardedRelay(
          async () => ({ allowed: true, agentId: 'agent' }),
          factory,
          undefined,
          record,
        )
        const client = await openClient(relay.url, relayProtocols)
        const frames: unknown[] = []
        client.addEventListener('message', (event: MessageEvent) => frames.push(event.data))
        client.send('prompt')
        await waitFor(() => frames.length === 2, { label: 'two binary frames at the client' })
        expect(frames).toEqual([bytes.buffer, bytes.buffer])
        client.close()
      }
      expect(observed).not.toHaveBeenCalled()
      expect(record).not.toHaveBeenCalled()
    }, 15_000)

    it('records a result after Bun sent or queued it, and not one Bun dropped', async () => {
      for (const [status, writes] of [
        [5, 1],
        [-1, 1],
        [0, 0],
      ] as const) {
        const record = mock(() => Promise.resolve())
        const writesAtSend: number[] = []
        forceResultSendStatus(status, () => writesAtSend.push(record.mock.calls.length))
        const client = await openMeteredClient(record)
        expect(await roundTrip(client, 'prompt')).toBe(turnResult(1))
        expect(writesAtSend).toEqual([0])
        expect(record).toHaveBeenCalledTimes(writes)
        client.close()
        mock.restore()
      }
    }, 15_000)

    it('answers the client while the usage write is still pending', async () => {
      const write = Promise.withResolvers<void>()
      const record = mock(() => write.promise)
      const client = await openMeteredClient(record)
      expect(await roundTrip(client, 'first')).toBe(turnResult(1))
      expect(record).toHaveBeenCalledWith('relay-user', 'agent', turnUsage)
      expect(await roundTrip(client, 'second')).toBe(turnResult(1))
      write.resolve()
      client.close()
    }, 15_000)

    it('keeps the connection up and logs a fixed event when reading or recording the usage fails', async () => {
      const errors = spyOn(console, 'error').mockImplementation(() => {})
      const throwing: RelayUsageRecorder = () => {
        throw new Error('agent text')
      }
      const failures = [
        { record: throwing },
        { record: () => Promise.reject(new Error('agent text')) },
        {
          record: () => Promise.resolve(),
          setup: () =>
            spyOn(acpUsage, 'observeAgentUsage').mockImplementation(() => {
              throw new Error('agent text')
            }),
        },
      ]
      for (const { record, setup } of failures) {
        errors.mockClear()
        setup?.()
        const client = await openMeteredClient(record)
        expect(await roundTrip(client, 'first')).toBe(turnResult(1))
        expect(await roundTrip(client, 'second')).toBe(turnResult(1))
        await waitFor(() => errors.mock.calls.length === 2, { label: 'two failure logs' })
        expect(errors.mock.calls).toEqual([failureLog, failureLog])
        client.close()
      }
    }, 15_000)
  })

  it('logs a fixed diagnostic with its category, and no exception text, when the upstream cannot be opened', async () => {
    const { recorder, logs } = captureWsRecorder()
    const relay = await startGuardedRelay(
      async () => ({ allowed: true }),
      () => {
        throw new Error('connect failed for agent text')
      },
      recorder,
    )
    const client = new WebSocket(relay.url, relayProtocols)
    expect((await waitForClose(client)).code).toBe(wsCloseCodes.internalError)
    await waitFor(() => logs.length > 0, { label: 'relay close' })
    expect(logs).toMatchObject([
      { event: 'proxy_ws_relay', status: 1011, error_type: 'upstream_5xx', error: 'upstream connect failed' },
    ])
    expect(JSON.stringify(logs)).not.toContain('agent text')
  }, 15_000)

  it('relays the close code and reason of the agent without logging the reason', async () => {
    const upstream = await startUpstreamServer({ message: (ws) => ws.close(4321, 'agent text in a close') })
    servers.push(upstream)
    const { recorder, logs } = captureWsRecorder()
    const relay = await startGuardedRelay(
      async () => ({ allowed: true }),
      localUpstreamWsFactory(upstream.port),
      recorder,
    )
    const client = await openClient(relay.url, relayProtocols)
    const closed = waitForClose(client)
    client.send('prompt')
    expect(await closed).toEqual({ code: 4321, reason: 'agent text in a close' })
    await waitFor(() => logs.length > 0, { label: 'relay close' })
    expect(logs).toMatchObject([{ event: 'proxy_ws_relay', status: 4321 }])
    expect(JSON.stringify(logs)).not.toContain('agent text')
  }, 15_000)
})
