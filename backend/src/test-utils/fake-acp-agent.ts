/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ServerWebSocket } from 'bun'

/** A JSON-RPC request the fake received. */
export type FakeAcpRequest = { id: number | string; method: string; params?: unknown }

/**
 * How the fake answers one request: a JSON-RPC result or error, raw frames sent as they are (text,
 * or binary for a `Uint8Array`),
 * nothing at all (`silent`), or a closed socket (`close`).
 */
export type FakeAcpReply =
  | { result: unknown }
  | { error: { code: number; message: string; data?: unknown } }
  | { frames: (string | Uint8Array)[] }
  | 'silent'
  | 'close'

/** Picks the reply to a request. `path` is the URL path the client dialed. */
export type FakeAcpResponder = (request: FakeAcpRequest, path: string) => FakeAcpReply

type SocketData = { path: string; headers: Headers }

/** The fake's `initialize` reply: the last path segment is the agent's title, so each test gets its own name. */
export const fakeAcpInitializeResult = (path: string) => ({
  protocolVersion: 1,
  agentInfo: {
    name: 'fake-acp-agent',
    title: path.split('/').filter(Boolean).at(-1) ?? 'Fake agent',
    version: '1.2.3',
  },
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    mcpCapabilities: { http: true, sse: false },
  },
})

/** The fake's `session/new` reply, with two modes and two models. */
export const fakeAcpNewSessionResult = {
  sessionId: 'fake-session',
  modes: {
    currentModeId: 'ask',
    availableModes: [
      { id: 'ask', name: 'Ask', description: 'Answers questions' },
      { id: 'code', name: 'Code' },
    ],
  },
  models: {
    currentModelId: 'fast',
    availableModels: [
      { modelId: 'fast', name: 'Fast model' },
      { modelId: 'deep', name: 'Deep model' },
    ],
  },
}

const defaultResponder: FakeAcpResponder = (request, path) => {
  if (request.method === 'initialize') {
    return { result: fakeAcpInitializeResult(path) }
  }
  if (request.method === 'session/new') {
    return { result: fakeAcpNewSessionResult }
  }
  return { error: { code: -32601, message: 'Method not found' } }
}

const parseRequest = (text: string): FakeAcpRequest | null => {
  try {
    const message = JSON.parse(text) as Partial<FakeAcpRequest>
    return typeof message.method === 'string' && message.id !== undefined ? (message as FakeAcpRequest) : null
  } catch {
    return null
  }
}

type FakeAcpAgentOptions = {
  port?: number
  respond?: FakeAcpResponder
  /** Serve `wss` with this certificate instead of plain `ws`. */
  tls?: { key: string; cert: string }
}

/**
 * A minimal ACP agent over WebSocket for tests, served by `Bun.serve` on loopback: one text frame
 * per JSON-RPC message, as the app's transport frames them. It answers `initialize` and
 * `session/new` unless `respond` says otherwise, and records each handshake, what clients sent and when they closed.
 * `GET /health` answers 200, for Playwright's `webServer`.
 */
export const startFakeAcpAgent = ({ port = 0, respond = defaultResponder, tls }: FakeAcpAgentOptions = {}) => {
  const state = { respond }
  const requests: FakeAcpRequest[] = []
  const handshakes: SocketData[] = []
  let closes = 0
  const closeListeners = new Set<() => void>()

  const reply = (socket: ServerWebSocket<SocketData>, request: FakeAcpRequest) => {
    const answer = state.respond(request, socket.data.path)
    if (answer === 'silent') {
      return
    }
    if (answer === 'close') {
      socket.close()
      return
    }
    if ('frames' in answer) {
      for (const frame of answer.frames) {
        socket.send(frame)
      }
      return
    }
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer }))
  }

  const server = Bun.serve<SocketData>({
    hostname: '127.0.0.1',
    port,
    ...(tls ? { tls } : {}),
    fetch: (request, srv) => {
      const url = new URL(request.url)
      if (url.pathname === '/health') {
        return new Response('ok')
      }
      if (srv.upgrade(request, { data: { path: url.pathname, headers: request.headers } })) {
        return undefined
      }
      return new Response('Upgrade required', { status: 426 })
    },
    websocket: {
      open: (socket) => {
        handshakes.push(socket.data)
      },
      message: (socket, data) => {
        const request = parseRequest(typeof data === 'string' ? data : new TextDecoder().decode(data))
        if (request) {
          requests.push(request)
          reply(socket, request)
        }
      },
      close: () => {
        closes += 1
        for (const listener of closeListeners) {
          listener()
        }
      },
    },
  })

  return {
    url: `${tls ? 'wss' : 'ws'}://127.0.0.1:${server.port}`,
    state,
    requests,
    handshakes,
    /** Resolves once the server has seen `count` sockets close. */
    waitForCloses: (count: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (closes >= count) {
            closeListeners.delete(check)
            resolve()
          }
        }
        closeListeners.add(check)
        check()
      }),
    stop: () => server.stop(true),
  }
}

export type FakeAcpAgent = ReturnType<typeof startFakeAcpAgent>

if (import.meta.main) {
  const portFlag = process.argv.indexOf('--port')
  const agent = startFakeAcpAgent({ port: portFlag === -1 ? 9887 : Number(process.argv[portFlag + 1]) })
  console.warn(`Fake ACP agent listening on ${agent.url}`)
}
