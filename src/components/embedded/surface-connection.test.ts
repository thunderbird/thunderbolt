/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getClock } from '@/testing-library'
import { describe, expect, it, spyOn } from 'bun:test'
import { z } from 'zod'

import {
  espDeadlinesMs,
  espErrorCodes,
  espLimits,
  espProtocolMarker,
  type EspMessage,
} from '@shared/embedded-surface-protocol'
import {
  createSurfaceConnection,
  defineSurfaceNotification,
  defineSurfaceRequest,
  SurfaceRpcError,
  type SurfaceConnectionOptions,
  type SurfaceTransportListener,
} from './surface-connection'

const sessionId = 'session-1'

/** An in-memory transport: the test plays the authenticated guest. */
const createFakeTransport = () => {
  const sent: EspMessage[] = []
  let listener: SurfaceTransportListener | null = null
  // An object, not a getter: `setup` spreads this, which would freeze a getter's value.
  const state = { unsubscribed: false }
  return {
    sent,
    state,
    transport: {
      send: (message: EspMessage) => {
        sent.push(message)
      },
      subscribe: (next: SurfaceTransportListener) => {
        listener = next
        return () => {
          state.unsubscribed = true
        }
      },
    },
    deliver: (data: unknown) => listener?.onMessage(data),
    closeFromGuest: () => listener?.onClose(),
  }
}

const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId } as const

const initializeParams = {
  protocolVersion: 1,
  surface: 'artifact',
  name: 'Chart',
  capabilities: { context: true, tools: true },
}

const setup = (overrides: Partial<SurfaceConnectionOptions> = {}) => {
  const fake = createFakeTransport()
  const connection = createSurfaceConnection({
    transport: fake.transport,
    sessionId,
    host: {
      name: 'Thunderbolt',
      capabilities: { context: true, tools: true, chat: true },
      context: { theme: 'dark', locale: 'en', platform: 'web' },
    },
    ...overrides,
  })
  const initialize = (params: unknown = initializeParams, extra: Record<string, unknown> = {}) =>
    fake.deliver({ ...envelope, id: 'init', method: 'ui/initialize', params, ...extra })
  return { ...fake, connection, initialize }
}

/** The last message the host sent, for asserting on replies. */
const lastSent = (sent: EspMessage[]) => sent[sent.length - 1]

/** The id of the last request the host sent. */
const lastRequestId = (sent: EspMessage[]): number => {
  const message = lastSent(sent)
  if (!('id' in message) || typeof message.id !== 'number') {
    throw new Error('the host has not sent a request')
  }
  return message.id
}

/** Lets queued microtasks (async handlers) run without moving fake time. */
const flush = () => getClock().tickAsync(0)

describe('handshake', () => {
  it('answers ui/initialize with the session, host capabilities and context', async () => {
    const { connection, initialize, sent } = setup()
    initialize()

    expect(lastSent(sent)).toEqual({
      ...envelope,
      id: 'init',
      result: {
        protocolVersion: 1,
        sessionId,
        hostName: 'Thunderbolt',
        capabilities: { context: true, tools: true, chat: true },
        hostContext: { theme: 'dark', locale: 'en', platform: 'web' },
      },
    })
    expect(await connection.ready).toMatchObject({ status: 'ready', guest: { surface: 'artifact', name: 'Chart' } })
    expect(connection.guest()?.capabilities).toEqual({ context: true, tools: true })
  })

  it('rejects an unsupported version with the versions the host does speak', () => {
    const { connection, initialize, sent } = setup()
    initialize({ ...initializeParams, protocolVersion: 99, shape: 'from the future' })

    expect(lastSent(sent)).toMatchObject({
      id: 'init',
      error: { code: espErrorCodes.unsupportedProtocolVersion, data: { supportedVersions: [1] } },
    })
    expect(connection.guest()).toBeNull()
  })

  it('answers malformed params with invalidParams and stays uninitialized', () => {
    const { connection, initialize, sent } = setup()
    initialize({ protocolVersion: 1, surface: 'toaster' })

    expect(lastSent(sent)).toMatchObject({ id: 'init', error: { code: espErrorCodes.invalidParams } })
    expect(connection.guest()).toBeNull()
  })

  it('refuses a second ui/initialize in the same session', () => {
    const { initialize, sent } = setup()
    initialize()
    initialize()

    expect(lastSent(sent)).toMatchObject({ id: 'init', error: { code: espErrorCodes.invalidRequest } })
  })

  it('times out rather than hanging when the initialize reply fails to send', async () => {
    const harness = setup()
    harness.transport.send = () => {
      throw new Error('DataCloneError')
    }

    expect(() => harness.initialize()).toThrow('DataCloneError')
    expect(harness.connection.guest()).toBeNull()
    await getClock().tickAsync(espDeadlinesMs.handshake)
    expect(await harness.connection.ready).toEqual({ status: 'timeout' })
  })

  it('times out, and closes, when the guest never initializes', async () => {
    const harness = setup()
    await getClock().tickAsync(espDeadlinesMs.handshake)

    expect(await harness.connection.ready).toEqual({ status: 'timeout' })
    expect(harness.state.unsubscribed).toBe(true)
  })

  it('ignores a late ui/initialize after the deadline closed the session', async () => {
    const fake = setup()
    await getClock().tickAsync(espDeadlinesMs.handshake)
    fake.initialize()

    expect(fake.sent).toEqual([])
    expect(fake.state.unsubscribed).toBe(true)
  })

  it('answers any other request before the handshake with invalidRequest', () => {
    const { deliver, sent } = setup()
    deliver({ ...envelope, id: 1, method: 'ui/open-chat', params: {} })

    expect(lastSent(sent)).toMatchObject({ id: 1, error: { code: espErrorCodes.invalidRequest } })
  })
})

describe('session checks', () => {
  it('ignores messages carrying another, previous or absent session id', () => {
    const { connection, deliver, sent } = setup()
    deliver({
      ...envelope,
      sessionId: 'previous-document',
      id: 'init',
      method: 'ui/initialize',
      params: initializeParams,
    })
    const { sessionId: _, ...sessionless } = envelope
    deliver({ ...sessionless, id: 'init', method: 'ui/initialize', params: initializeParams })

    expect(sent).toEqual([])
    expect(connection.guest()).toBeNull()
  })

  it('accepts a sessionless first ui/initialize only when the profile allows it', async () => {
    const { connection, deliver, sent } = setup({ allowSessionlessInitialize: true })
    const { sessionId: _, ...sessionless } = envelope
    deliver({ ...sessionless, id: 'init', method: 'ui/initialize', params: initializeParams })

    expect(lastSent(sent)).toMatchObject({ sessionId, result: { sessionId } })
    expect((await connection.ready).status).toBe('ready')
  })

  it('requires the session id on every message after a sessionless initialize', () => {
    const { deliver, sent } = setup({ allowSessionlessInitialize: true })
    const { sessionId: _, ...sessionless } = envelope
    deliver({ ...sessionless, id: 'init', method: 'ui/initialize', params: initializeParams })
    const before = sent.length
    deliver({ ...sessionless, id: 'init-2', method: 'ui/initialize', params: initializeParams })
    deliver({ ...sessionless, id: 3, method: 'anything' })

    expect(sent).toHaveLength(before)
  })

  it('never answers a malformed message from another session', () => {
    const { deliver, sent } = setup()
    deliver({ ...envelope, sessionId: 'other', id: 7, method: 'x', result: 1 })

    expect(sent).toEqual([])
  })

  it('admits a sessionless payload only as a well-formed ui/initialize', () => {
    const { connection, deliver, sent } = setup({ allowSessionlessInitialize: true })
    const { sessionId: _, ...sessionless } = envelope
    deliver({ ...sessionless, id: 1, method: 'ui/other' })
    deliver({ ...sessionless, method: 'ui/initialize', params: initializeParams })
    deliver({ ...sessionless, id: 'init', method: 'ui/initialize', result: 'confused' })
    deliver({ ...sessionless, id: 2, result: 'a reply' })

    expect(sent).toEqual([])
    expect(connection.guest()).toBeNull()
  })
})

describe('guest → host requests', () => {
  const echo = defineSurfaceRequest({
    paramsSchema: z.object({ text: z.string() }),
    handle: ({ text }) => ({ echoed: text }),
  })

  it('dispatches to the handler and replies with its result', async () => {
    const { deliver, initialize, sent } = setup({ requests: { 'ui/echo': echo } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/echo', params: { text: 'hi' } })
    await flush()

    expect(lastSent(sent)).toEqual({ ...envelope, id: 2, result: { echoed: 'hi' } })
  })

  it('answers unknown methods with methodNotFound, including prototype names', () => {
    const { deliver, initialize, sent } = setup({ requests: { 'ui/echo': echo } })
    initialize()
    for (const method of ['ui/unknown', 'toString', 'constructor', '__proto__']) {
      deliver({ ...envelope, id: method, method })
      expect(lastSent(sent)).toMatchObject({ id: method, error: { code: espErrorCodes.methodNotFound } })
    }
  })

  it('answers invalid params with invalidParams without running the handler', async () => {
    let ran = false
    const guarded = defineSurfaceRequest({
      paramsSchema: z.object({ text: z.string() }),
      handle: () => {
        ran = true
      },
    })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/echo': guarded } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/echo', params: { text: 5 } })
    await flush()

    expect(ran).toBe(false)
    expect(lastSent(sent)).toMatchObject({ id: 2, error: { code: espErrorCodes.invalidParams } })
  })

  it('refuses a method whose host capability was not offered', () => {
    const auth = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      requires: 'auth',
      handle: () => ({ token: 'secret' }),
    })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/request-auth-token': auth } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/request-auth-token' })

    expect(lastSent(sent)).toMatchObject({ id: 2, error: { code: espErrorCodes.capabilityUnavailable } })
  })

  it('reports a SurfaceRpcError with its own code and bounded message', async () => {
    const blocked = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      handle: () => {
        throw new SurfaceRpcError(espErrorCodes.actionBlocked, 'x'.repeat(2_000))
      },
    })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/act': blocked } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/act' })
    await flush()

    const reply = lastSent(sent)
    expect(reply).toMatchObject({ id: 2, error: { code: espErrorCodes.actionBlocked } })
    expect('error' in reply && reply.error.message.length).toBe(espLimits.errorMessage)
  })

  it('hides any other handler failure behind a generic internalError', async () => {
    const broken = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      handle: () => {
        throw new Error('database password is hunter2')
      },
    })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/broken': broken } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/broken' })
    await flush()

    expect(lastSent(sent)).toEqual({
      ...envelope,
      id: 2,
      error: { code: espErrorCodes.internalError, message: 'Internal error' },
    })
  })

  it('ignores a request reusing an id that is still outstanding', async () => {
    const slow = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => new Promise(() => {}) })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    const before = sent.length
    deliver({ ...envelope, id: 2, method: 'ui/slow' })
    deliver({ ...envelope, id: 2, method: 'ui/slow' })
    await flush()

    expect(sent).toHaveLength(before)
  })

  it('treats string and numeric ids as different requests', async () => {
    const slow = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => new Promise(() => {}) })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow, 'ui/echo': echo } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/slow' })
    deliver({ ...envelope, id: '2', method: 'ui/echo', params: { text: 'ok' } })
    await flush()

    expect(lastSent(sent)).toMatchObject({ id: '2', result: { echoed: 'ok' } })
  })

  it('bounds how many guest requests run at once', async () => {
    const slow = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => new Promise(() => {}) })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    for (let id = 0; id < espLimits.concurrentGuestRequests; id++) {
      deliver({ ...envelope, id, method: 'ui/slow' })
    }
    deliver({ ...envelope, id: 'one-too-many', method: 'ui/slow' })

    expect(lastSent(sent)).toMatchObject({ id: 'one-too-many', error: { code: espErrorCodes.actionBlocked } })
  })

  it('frees a concurrency slot when a handler settles, whether it resolves or throws', async () => {
    const releases: Array<(outcome: 'resolve' | 'throw') => void> = []
    const held = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      handle: () =>
        new Promise((resolve, reject) => {
          releases.push((outcome) => (outcome === 'resolve' ? resolve('done') : reject(new Error('failed'))))
        }),
    })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/held': held, 'ui/echo': echo } })
    initialize()
    for (let id = 0; id < espLimits.concurrentGuestRequests; id++) {
      deliver({ ...envelope, id, method: 'ui/held' })
    }
    releases[0]('resolve')
    releases[1]('throw')
    await flush()
    deliver({ ...envelope, id: 'after-resolve', method: 'ui/echo', params: { text: 'a' } })
    deliver({ ...envelope, id: 'after-throw', method: 'ui/echo', params: { text: 'b' } })
    await flush()

    expect(sent.at(-2)).toMatchObject({ id: 'after-resolve', result: { echoed: 'a' } })
    expect(sent.at(-1)).toMatchObject({ id: 'after-throw', result: { echoed: 'b' } })
  })

  it('runs the handler only once when a request id is reused while outstanding', async () => {
    const calls: unknown[] = []
    const slow = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      handle: (params) => {
        calls.push(params)
        return new Promise(() => {})
      },
    })
    const { deliver, initialize } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/slow', params: 'first' })
    deliver({ ...envelope, id: 2, method: 'ui/slow', params: 'second' })
    await flush()

    expect(calls).toEqual(['first'])
  })

  it('replies with a null result when the handler returns nothing', async () => {
    const silent = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => undefined })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/silent': silent } })
    initialize()
    deliver({ ...envelope, id: 3, method: 'ui/silent' })
    await flush()

    expect(lastSent(sent)).toEqual({ ...envelope, id: 3, result: null })
  })

  it('answers a malformed request with invalidRequest when its id is recoverable', () => {
    const { deliver, initialize, sent } = setup()
    initialize()
    deliver({ ...envelope, id: 9, method: 'x', result: 'confused' })

    expect(lastSent(sent)).toMatchObject({ id: 9, error: { code: espErrorCodes.invalidRequest } })
  })

  it('stays silent on a malformed request reusing an id that is still outstanding', async () => {
    const slow = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => new Promise(() => {}) })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    deliver({ ...envelope, id: 7, method: 'ui/slow' })
    await flush()
    const before = sent.length
    deliver({ ...envelope, id: 7, method: 'x', result: 'confused' })

    expect(sent).toHaveLength(before)
  })

  it('stays silent on a repeated ui/initialize reusing an id that is still outstanding', async () => {
    const slow = defineSurfaceRequest({ paramsSchema: z.unknown(), handle: () => new Promise(() => {}) })
    const { deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    deliver({ ...envelope, id: 7, method: 'ui/slow' })
    await flush()
    const before = sent.length
    initialize(initializeParams, { id: 7 })

    expect(sent).toHaveLength(before)
  })

  it('stays silent on a malformed message with no recoverable id', () => {
    const { deliver, initialize, sent } = setup()
    initialize()
    const before = sent.length
    deliver({ ...envelope, id: { not: 'an id' }, method: 'x' })

    expect(sent).toHaveLength(before)
  })

  it('aborts in-flight handlers on close and sends nothing afterwards', async () => {
    let signal: AbortSignal | null = null
    let finish: (value: unknown) => void = () => {}
    const slow = defineSurfaceRequest({
      paramsSchema: z.unknown(),
      handle: (_, context) => {
        signal = context.signal
        return new Promise((resolve) => {
          finish = resolve
        })
      },
    })
    const { connection, deliver, initialize, sent } = setup({ requests: { 'ui/slow': slow } })
    initialize()
    deliver({ ...envelope, id: 2, method: 'ui/slow' })
    const before = sent.length
    connection.close()
    finish({ late: true })
    await flush()

    expect(signal!.aborted).toBe(true)
    expect(sent).toHaveLength(before)
  })
})

describe('guest → host notifications', () => {
  it('dispatches valid notifications after the handshake', () => {
    const received: string[] = []
    const errors = defineSurfaceNotification({
      paramsSchema: z.object({ message: z.string() }),
      handle: ({ message }) => received.push(message),
    })
    const { deliver, initialize } = setup({ notifications: { 'ui/notifications/error': errors } })
    deliver({ ...envelope, method: 'ui/notifications/error', params: { message: 'too early' } })
    initialize()
    deliver({ ...envelope, method: 'ui/notifications/error', params: { message: 'boom' } })
    deliver({ ...envelope, method: 'ui/notifications/error', params: { message: 7 } })
    deliver({ ...envelope, method: 'toString' })

    expect(received).toEqual(['boom'])
  })

  it('logs a registered method name, never a method name the guest chose', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const errors = defineSurfaceNotification({ paramsSchema: z.object({ message: z.string() }), handle: () => {} })
    const { deliver, initialize } = setup({ notifications: { 'ui/notifications/error': errors } })
    initialize()
    deliver({ ...envelope, method: 'ui/notifications/error', params: { message: 7 } })
    deliver({ ...envelope, method: 'secret-token-in-a-method-name' })
    const logged = warn.mock.calls.map(([line]) => String(line))
    warn.mockRestore()

    expect(logged).toEqual([
      '[esp] invalid params on notification ui/notifications/error',
      '[esp] unknown notification',
    ])
  })

  it('contains a throwing notification handler instead of leaking it to the transport', () => {
    const received: string[] = []
    const flaky = defineSurfaceNotification({
      paramsSchema: z.object({ message: z.string() }),
      handle: ({ message }) => {
        if (message === 'throw') {
          throw new Error('handler bug')
        }
        received.push(message)
      },
    })
    const { deliver, initialize } = setup({ notifications: { 'ui/flaky': flaky } })
    initialize()

    expect(() => deliver({ ...envelope, method: 'ui/flaky', params: { message: 'throw' } })).not.toThrow()
    deliver({ ...envelope, method: 'ui/flaky', params: { message: 'still works' } })
    expect(received).toEqual(['still works'])
  })
})

describe('host → guest requests', () => {
  const resultSchema = z.object({ tools: z.array(z.string()) })

  const ready = () => {
    const harness = setup()
    harness.initialize()
    return harness
  }

  it('resolves with the validated result of the matching reply', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('tools/list', {}, { deadlineMs: 1_000, resultSchema, requires: 'tools' })
    expect(lastSent(sent)).toMatchObject({ ...envelope, method: 'tools/list', params: {} })
    deliver({ ...envelope, id: lastRequestId(sent), result: { tools: ['a'] } })
    expect(await answer).toEqual({ status: 'ok', result: { tools: ['a'] } })
  })

  it('correlates concurrent replies by id, out of order', async () => {
    const { connection, deliver, sent } = ready()
    const first = connection.request('a', {}, { deadlineMs: 1_000, resultSchema: z.string() })
    const firstId = lastRequestId(sent)
    const second = connection.request('b', {}, { deadlineMs: 1_000, resultSchema: z.string() })
    const secondId = lastRequestId(sent)

    deliver({ ...envelope, id: secondId, result: 'second' })
    deliver({ ...envelope, id: firstId, result: 'first' })

    expect(await first).toEqual({ status: 'ok', result: 'first' })
    expect(await second).toEqual({ status: 'ok', result: 'second' })
  })

  it('ignores a reply carrying another session id', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('ui/context', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })
    deliver({ ...envelope, sessionId: 'previous-document', id: lastRequestId(sent), result: 'spoofed' })
    await getClock().tickAsync(1_000)

    expect(await answer).toEqual({ status: 'timeout' })
  })

  it('drops over-budget error data from the guest but keeps the error', async () => {
    const { connection, deliver, sent } = ready()
    const small = connection.request('a', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })
    deliver({ ...envelope, id: lastRequestId(sent), error: { code: -1, message: 'small', data: { hint: 'ok' } } })
    const large = connection.request('b', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })
    const huge = 'x'.repeat(espLimits.errorData + 1)
    deliver({ ...envelope, id: lastRequestId(sent), error: { code: -1, message: 'large', data: huge } })

    expect(await small).toEqual({ status: 'error', error: { code: -1, message: 'small', data: { hint: 'ok' } } })
    expect(await large).toEqual({ status: 'error', error: { code: -1, message: 'large' } })
  })

  it('rejects, and leaves nothing pending, when the transport throws while sending', async () => {
    const harness = ready()
    harness.transport.send = () => {
      throw new Error('DataCloneError')
    }

    await expect(harness.connection.request('a', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })).rejects.toThrow(
      'DataCloneError',
    )
    await getClock().tickAsync(1_000)
  })

  it('settles as invalid at once on a malformed reply, without answering it', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('ui/context', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })
    const id = lastRequestId(sent)
    const before = sent.length
    deliver({ ...envelope, id, error: { code: 'oops', message: 'bad' } })

    expect(await answer).toEqual({ status: 'invalid' })
    expect(sent).toHaveLength(before)
  })

  it('settles as invalid on a reply carrying neither result nor error', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('ui/context', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })
    deliver({ ...envelope, id: lastRequestId(sent) })

    expect(await answer).toEqual({ status: 'invalid' })
  })

  it('ignores a malformed reply that matches no outstanding request', () => {
    const { deliver, sent } = ready()
    const before = sent.length
    deliver({ ...envelope, id: 42, error: { code: 'oops', message: 'bad' } })
    deliver({ ...envelope, id: 'guest-id' })

    expect(sent).toHaveLength(before)
  })

  it('settles as invalid when the result fails the schema', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('tools/list', {}, { deadlineMs: 1_000, resultSchema })
    deliver({ ...envelope, id: lastRequestId(sent), result: { tools: 'nope' } })

    expect(await answer).toEqual({ status: 'invalid' })
  })

  it("settles with the guest's reported error", async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('tools/call', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })
    deliver({
      ...envelope,
      id: lastRequestId(sent),
      error: { code: espErrorCodes.staleDocument, message: 'Document changed' },
    })

    expect(await answer).toEqual({
      status: 'error',
      error: { code: espErrorCodes.staleDocument, message: 'Document changed' },
    })
  })

  it('times out locally when the guest never answers', async () => {
    const { connection } = ready()
    const answer = connection.request(
      'tools/list',
      {},
      { deadlineMs: espDeadlinesMs.toolDiscovery, resultSchema: z.unknown() },
    )
    await getClock().tickAsync(espDeadlinesMs.toolDiscovery)

    expect(await answer).toEqual({ status: 'timeout' })
  })

  it('ignores late and duplicate replies', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('x', {}, { deadlineMs: 100, resultSchema: z.string() })
    const id = lastRequestId(sent)
    deliver({ ...envelope, id, result: 'first' })
    deliver({ ...envelope, id, result: 'second' })
    expect(await answer).toEqual({ status: 'ok', result: 'first' })

    const late = connection.request('y', {}, { deadlineMs: 100, resultSchema: z.string() })
    const lateId = lastRequestId(sent)
    await getClock().tickAsync(100)
    deliver({ ...envelope, id: lateId, result: 'too late' })
    expect(await late).toEqual({ status: 'timeout' })
  })

  it('does not let a string id answer a numeric request', async () => {
    const { connection, deliver, sent } = ready()
    const answer = connection.request('x', {}, { deadlineMs: 100, resultSchema: z.string() })
    deliver({ ...envelope, id: String(lastRequestId(sent)), result: 'spoofed' })
    await getClock().tickAsync(100)

    expect(await answer).toEqual({ status: 'timeout' })
  })

  it('refuses at once a request needing a capability the guest never declared', async () => {
    const { connection, sent } = ready()
    const before = sent.length
    const answer = await connection.request(
      'ui/dom/snapshot',
      {},
      {
        deadlineMs: 1_000,
        resultSchema: z.unknown(),
        requires: 'selection',
      },
    )

    expect(answer).toMatchObject({ status: 'error', error: { code: espErrorCodes.capabilityUnavailable } })
    expect(sent).toHaveLength(before)
  })

  it('refuses every request before the handshake', async () => {
    const { connection, sent } = setup()
    const answer = await connection.request('tools/list', {}, { deadlineMs: 1_000, resultSchema: z.unknown() })

    expect(answer).toMatchObject({ status: 'error', error: { code: espErrorCodes.capabilityUnavailable } })
    expect(sent).toEqual([])
  })

  it('settles everything outstanding as closed on teardown', async () => {
    const { connection } = ready()
    const first = connection.request('a', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })
    const second = connection.request('b', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })
    connection.close()

    expect(await first).toEqual({ status: 'closed' })
    expect(await second).toEqual({ status: 'closed' })
    expect(await connection.request('c', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })).toEqual({
      status: 'closed',
    })
  })

  it('closes when the transport reports the document went away', async () => {
    const harness = ready()
    const answer = harness.connection.request('a', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })
    harness.closeFromGuest()

    expect(await answer).toEqual({ status: 'closed' })
    expect(harness.state.unsubscribed).toBe(true)
  })

  it('settles ready as closed when torn down before the handshake', async () => {
    const { connection } = setup()
    connection.close()

    expect(await connection.ready).toEqual({ status: 'closed' })
  })

  it('closes cleanly when the transport reports a close while subscribing', async () => {
    const state = { unsubscribed: false }
    const connection = createSurfaceConnection({
      transport: {
        send: () => {},
        subscribe: (listener) => {
          listener.onClose()
          return () => {
            state.unsubscribed = true
          }
        },
      },
      sessionId,
      host: {
        name: 'Thunderbolt',
        capabilities: {},
        context: { theme: 'dark', locale: 'en', platform: 'web' },
      },
    })

    expect(await connection.ready).toEqual({ status: 'closed' })
    expect(state.unsubscribed).toBe(true)
    expect(await connection.request('a', {}, { deadlineMs: 10_000, resultSchema: z.unknown() })).toEqual({
      status: 'closed',
    })
  })
})

describe('host → guest notifications', () => {
  it('sends only after the handshake', () => {
    const { connection, initialize, sent } = setup()
    connection.notify('ui/notifications/host-context-changed', { theme: 'light' })
    expect(sent).toEqual([])

    initialize()
    connection.notify('ui/notifications/host-context-changed', { theme: 'light' })
    expect(lastSent(sent)).toEqual({
      ...envelope,
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light' },
    })
  })
})
