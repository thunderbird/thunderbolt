/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ServerWebSocket } from 'bun'

/** A JSON-RPC request the fake received. */
export type FakeAcpRequest = { id: number | string; method: string; params?: unknown }

/**
 * How the fake answers one request: a JSON-RPC result or error, raw frames sent as they are (text,
 * or binary for a `Uint8Array`), text frames sent one every `everyMs` while the socket is open
 * (`stream`), nothing at all (`silent`), a closed socket (`close`), or a socket closed with a code
 * and reason of its own.
 */
export type FakeAcpReply =
  | { result: unknown }
  | { error: { code: number; message: string; data?: unknown } }
  | { frames: (string | Uint8Array)[] }
  | { stream: string[]; everyMs: number }
  | { close: { code: number; reason: string } }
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

/** The text the fake streams back for every prompt. */
export const fakeAcpReplyText = 'Hello from the fake agent.'

/** The token counts the fake reports for every turn. */
export const fakeAcpTurnUsage = { inputTokens: 3725, outputTokens: 29, totalTokens: 3754 }

/** The fake's answer to `session/prompt`: one streamed text chunk, then the turn's result with its usage. */
export const fakeAcpPromptFrames = (request: FakeAcpRequest) => {
  const { sessionId } = request.params as { sessionId: string }
  return [
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fakeAcpReplyText } },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn', usage: fakeAcpTurnUsage } }),
  ]
}

/** How the fake answers when a test sets no `respond` of its own. */
export const fakeAcpDefaultResponder: FakeAcpResponder = (request, path) => {
  if (request.method === 'initialize') {
    return { result: fakeAcpInitializeResult(path) }
  }
  if (request.method === 'session/new') {
    return { result: fakeAcpNewSessionResult }
  }
  if (request.method === 'session/prompt') {
    return { frames: fakeAcpPromptFrames(request) }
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
export const startFakeAcpAgent = ({ port = 0, respond = fakeAcpDefaultResponder, tls }: FakeAcpAgentOptions = {}) => {
  const state = { respond }
  const requests: FakeAcpRequest[] = []
  /** Every frame clients sent, as text, and whether it came as a binary frame. */
  const frames: { text: string; binary: boolean }[] = []
  const handshakes: SocketData[] = []
  let closes = 0
  /** The path of each socket that closed, in order. */
  const closedPaths: string[] = []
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
    if ('close' in answer) {
      socket.close(answer.close.code, answer.close.reason)
      return
    }
    if ('frames' in answer) {
      for (const frame of answer.frames) {
        socket.send(frame)
      }
      return
    }
    if ('stream' in answer) {
      const sendNext = (index: number) => {
        if (index >= answer.stream.length || socket.readyState !== WebSocket.OPEN) {
          return
        }
        socket.send(answer.stream[index])
        setTimeout(() => sendNext(index + 1), answer.everyMs)
      }
      sendNext(0)
      return
    }
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer }))
  }

  /** Resolves once `done` holds, rechecked after every close. */
  const waitUntil = (done: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (done()) {
          closeListeners.delete(check)
          resolve()
        }
      }
      closeListeners.add(check)
      check()
    })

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
        const binary = data instanceof Uint8Array
        const text = binary ? new TextDecoder().decode(data) : data
        frames.push({ text, binary })
        const request = parseRequest(text)
        if (request) {
          requests.push(request)
          reply(socket, request)
        }
      },
      close: (socket) => {
        closes += 1
        closedPaths.push(socket.data.path)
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
    frames,
    handshakes,
    /** Resolves once the server has seen `count` sockets close. */
    waitForCloses: (count: number) => waitUntil(() => closes >= count),
    /** Resolves once a socket dialed at `path` has closed; a path of its own per test keeps others' closes out. */
    waitForClose: (path: string) => waitUntil(() => closedPaths.includes(path)),
    stop: () => server.stop(true),
  }
}

export type FakeAcpAgent = ReturnType<typeof startFakeAcpAgent>

if (import.meta.main) {
  const portFlag = process.argv.indexOf('--port')
  const agent = startFakeAcpAgent({ port: portFlag === -1 ? 9887 : Number(process.argv[portFlag + 1]) })
  console.warn(`Fake ACP agent listening on ${agent.url}`)
}
