/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  type FakeAcpAgent,
  type FakeAcpRequest,
  fakeAcpInitializeResult,
  startFakeAcpAgent,
} from '@/test-utils/fake-acp-agent'
import { generateTestCert } from '@/test-utils/tls-cert'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { thunderboltAcpMetaKey } from '@shared/agent-core/skills'
import { APIError } from 'better-auth'
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { type OrgAgentSocketFactory, openProbeSocket, probeOrgAgent, toOrgAgentCapabilities } from './agent-probe'

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(APIError)
    const apiError = error as APIError
    return { code: (apiError.body as { code: string }).code, message: apiError.message, status: apiError.statusCode }
  }
  throw new Error('expected the probe to fail')
}

describe('probeOrgAgent', () => {
  let agent: FakeAcpAgent
  let spies: ConsoleSpies

  beforeAll(() => {
    spies = setupConsoleSpy()
  })

  afterAll(() => {
    spies.restore()
  })

  beforeEach(() => {
    agent = startFakeAcpAgent()
    spies.error.mockClear()
  })

  afterEach(async () => {
    await agent.stop()
  })

  const answerSessionWith = (result: unknown) => {
    agent.state.respond = (request, path) =>
      request.method === 'initialize' ? { result: fakeAcpInitializeResult(path) } : { result }
  }

  it('maps every field of the replies and closes the socket', async () => {
    const capabilities = await probeOrgAgent(`${agent.url}/agents/Helper`)
    expect(capabilities).toEqual({
      protocolVersion: 1,
      agentInfo: { name: 'fake-acp-agent', title: 'Helper', version: '1.2.3' },
      loadSession: true,
      skills: false,
      resume: false,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: false },
      modes: [
        { id: 'ask', name: 'Ask', description: 'Answers questions' },
        { id: 'code', name: 'Code' },
      ],
      models: [
        { id: 'fast', name: 'Fast model' },
        { id: 'deep', name: 'Deep model' },
      ],
    })
    expect(agent.requests.map((request) => request.method)).toEqual(['initialize', 'session/new'])
    expect(agent.requests[1].params).toEqual({ cwd: '.', mcpServers: [] })
    await agent.waitForCloses(1)
  })

  it('reads wire skills, resume and the config option fallback', async () => {
    agent.state.respond = (request) =>
      request.method === 'initialize'
        ? {
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: { [thunderboltAcpMetaKey]: { skills: true } },
                sessionCapabilities: { resume: {} },
              },
            },
          }
        : {
            result: {
              sessionId: 's',
              configOptions: [
                {
                  type: 'select',
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  currentValue: 'plan',
                  options: [{ value: 'plan', name: 'Plan' }],
                },
                {
                  type: 'select',
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  currentValue: 'a',
                  options: [{ group: 'g', name: 'Group', options: [{ value: 'a', name: 'Model A' }] }],
                },
              ],
            },
          }
    expect(await probeOrgAgent(agent.url)).toMatchObject({
      agentInfo: null,
      skills: true,
      resume: true,
      modes: [{ id: 'plan', name: 'Plan' }],
      models: [{ id: 'a', name: 'Model A' }],
    })
  })

  it('maps a reply with only a protocol version to the defaults, dropping a mode without an id', async () => {
    agent.state.respond = (request) =>
      request.method === 'initialize'
        ? { result: { protocolVersion: 1 } }
        : { result: { sessionId: 's', modes: { currentModeId: 'x', availableModes: [{ name: 'No id' }] } } }
    expect(await probeOrgAgent(agent.url)).toEqual({
      protocolVersion: 1,
      agentInfo: null,
      loadSession: false,
      skills: false,
      resume: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      modes: [],
      models: [],
    })
  })

  it('bounds the number of modes and the length of names', async () => {
    const longName = 'n'.repeat(500)
    answerSessionWith({
      sessionId: 's',
      modes: {
        currentModeId: 'm0',
        availableModes: Array.from({ length: 150 }, (_, index) => ({ id: `m${index}`, name: longName })),
      },
    })
    const { modes } = await probeOrgAgent(agent.url)
    expect(modes).toHaveLength(100)
    expect(modes[0].name).toHaveLength(200)
  })

  it('times out with a fixed message, and closes the socket', async () => {
    agent.state.respond = () => 'silent'
    const failure = await codeOf(probeOrgAgent(agent.url, { timeoutMs: 50 }))
    expect(failure).toEqual({
      code: 'ORG_AGENT_TIMEOUT',
      message: "The agent didn't answer within 30 seconds.",
      status: 422,
    })
    await agent.waitForCloses(1)
  })

  it('times out on a DNS lookup that never resolves', async () => {
    const failure = await codeOf(
      probeOrgAgent('wss://agent.example.test/acp', { timeoutMs: 50, dnsLookup: () => new Promise(() => {}) }),
    )
    expect(failure.code).toBe('ORG_AGENT_TIMEOUT')
  })

  it('reports a refused port and a close mid-handshake as unreachable', async () => {
    const closed = startFakeAcpAgent()
    const refusedUrl = closed.url
    await closed.stop()
    expect((await codeOf(probeOrgAgent(refusedUrl))).code).toBe('ORG_AGENT_UNREACHABLE')

    agent.state.respond = (request, path) =>
      request.method === 'initialize' ? { result: fakeAcpInitializeResult(path) } : 'close'
    expect((await codeOf(probeOrgAgent(agent.url))).code).toBe('ORG_AGENT_UNREACHABLE')
  })

  /** A valid reply to `request`, which a probe without the check under test would accept. */
  const validReply = (request: FakeAcpRequest, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      result: { ...(request.method === 'initialize' ? fakeAcpInitializeResult('/') : { sessionId: 's' }), ...extra },
    })
  const notification = (pad = '') => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { pad } })

  const hostileReplies: Record<string, (request: FakeAcpRequest) => (string | Uint8Array)[]> = {
    'a frame that is not JSON': () => ['not json'],
    'a binary frame': (request) => [new TextEncoder().encode(validReply(request))],
    'a frame over 256 KiB': (request) => [validReply(request, { pad: 'x'.repeat(300 * 1024) })],
    'more than 1 MiB in frames each under 256 KiB': (request) => [
      ...Array.from({ length: 5 }, () => notification('x'.repeat(250 * 1024))),
      validReply(request),
    ],
    'an object that is not JSON-RPC': () => [JSON.stringify({ hello: 'world' })],
    'a response to an id it was not sent': () => [JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} })],
    'a response with a null error': (request) => [JSON.stringify({ jsonrpc: '2.0', id: request.id, error: null })],
    'a response with neither result nor error': (request) => [JSON.stringify({ jsonrpc: '2.0', id: request.id })],
    'more than 64 frames': (request) => [...Array.from({ length: 65 }, () => notification()), validReply(request)],
  }

  for (const [name, frames] of Object.entries(hostileReplies)) {
    it(`refuses ${name} as not ACP, without logging it`, async () => {
      agent.state.respond = (request) => ({ frames: frames(request) })
      expect((await codeOf(probeOrgAgent(agent.url))).code).toBe('ORG_AGENT_NOT_ACP')
      expect(spies.error).not.toHaveBeenCalled()
    })
  }

  it('answers an agent request itself, never passing it to the SDK', async () => {
    agent.state.respond = (request, path) => {
      if (request.method === 'initialize') {
        return {
          frames: [
            JSON.stringify({ jsonrpc: '2.0', id: 'agent-1', method: 'fs/read_text_file', params: { path: '/x' } }),
            JSON.stringify({ jsonrpc: '2.0', method: 'unknown/notice', params: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fakeAcpInitializeResult(path) }),
          ],
        }
      }
      return request.method === 'session/new' ? { result: { sessionId: 's' } } : 'silent'
    }
    expect((await probeOrgAgent(agent.url)).protocolVersion).toBe(1)
    expect(spies.error).not.toHaveBeenCalled()
  })

  it('rethrows our own failure while answering an agent request, rather than calling it not ACP', async () => {
    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? {
            frames: [
              JSON.stringify({ jsonrpc: '2.0', id: 'agent-1', method: 'fs/read_text_file', params: {} }),
              JSON.stringify({ jsonrpc: '2.0', id: request.id, result: fakeAcpInitializeResult(path) }),
            ],
          }
        : 'silent'
    const openSocket: OrgAgentSocketFactory = (url, options) => {
      const socket = openProbeSocket(url, options)
      const send = socket.send.bind(socket)
      socket.send = (data) => {
        if (typeof data === 'string' && data.includes('Method not found')) {
          throw new Error('send failed')
        }
        send(data)
      }
      return socket
    }
    await expect(probeOrgAgent(agent.url, { openSocket })).rejects.toThrow('send failed')
  })

  it('refuses a reply without a numeric protocol version', async () => {
    agent.state.respond = () => ({ result: { protocolVersion: 'one' } })
    expect((await codeOf(probeOrgAgent(agent.url))).code).toBe('ORG_AGENT_NOT_ACP')
  })

  it('refuses a JSON-RPC error on session/new, and asks for no sign-in support', async () => {
    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? { result: fakeAcpInitializeResult(path) }
        : { error: { code: -32603, message: 'secret agent text at wss://agent.example.test' } }
    const failure = await codeOf(probeOrgAgent(agent.url))
    expect(failure.code).toBe('ORG_AGENT_NOT_ACP')
    expect(failure.message).not.toContain('secret')

    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? { result: fakeAcpInitializeResult(path) }
        : { error: { code: -32000, message: 'Authentication required' } }
    expect((await codeOf(probeOrgAgent(agent.url))).code).toBe('ORG_AGENT_AUTH_REQUIRED')
  })

  for (const address of ['10.0.0.1', '169.254.169.254', '::1']) {
    it(`refuses a host that resolves to ${address}, opening no socket`, async () => {
      let opened = 0
      const openSocket: OrgAgentSocketFactory = () => {
        opened += 1
        throw new Error('no socket expected')
      }
      const failure = await codeOf(
        probeOrgAgent('wss://agent.example.test/acp', {
          dnsLookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
          openSocket,
        }),
      )
      expect(failure).toMatchObject({ code: 'ORG_URL_BLOCKED', status: 400 })
      expect(failure.message).not.toContain('agent.example.test')
      expect(opened).toBe(0)
    })
  }

  it('offers the agent no compression, so the frame budget counts what arrives', async () => {
    await probeOrgAgent(agent.url)
    expect(agent.handshakes[0].headers.get('sec-websocket-extensions')).toBeNull()
  })

  it('dials the pinned address with the host and port, and the real name for TLS', async () => {
    const dialed: Parameters<OrgAgentSocketFactory>[] = []
    const openSocket: OrgAgentSocketFactory = (url, options) => {
      dialed.push([url, options])
      throw new Error('stop here')
    }
    // A failure that is neither the agent's nor the network's is rethrown as is.
    await expect(
      probeOrgAgent('wss://agent.example.test:8443/acp', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        openSocket,
      }),
    ).rejects.toThrow('stop here')
    expect(dialed).toEqual([
      [
        'wss://93.184.216.34:8443/acp',
        { headers: { Host: 'agent.example.test:8443' }, tls: { serverName: 'agent.example.test' } },
      ],
    ])
  })

  it('never quotes the URL in an error', async () => {
    const closed = startFakeAcpAgent()
    const url = `${closed.url}/private-path-token`
    await closed.stop()
    const failure = await codeOf(probeOrgAgent(url))
    expect(failure.message).not.toContain('private-path-token')
    expect(failure.message).not.toContain('127.0.0.1')
  })
})

// A real TLS handshake on the pinned address: the dial-argument test above only proves what is
// passed, so this guards against a Bun upgrade that stops honouring `Host` or `tls.serverName`
// for an IP URL. Only the IP and port are rewritten, to reach the local server.
describe('probeOrgAgent over pinned wss', () => {
  const hostname = 'agent.example.test'
  let spies: ConsoleSpies
  let cert: string
  let wrongCert: string
  let agent: FakeAcpAgent
  let wrongNameAgent: FakeAcpAgent

  beforeAll(() => {
    spies = setupConsoleSpy()
    const generated = generateTestCert(hostname)
    cert = generated.cert
    agent = startFakeAcpAgent({ tls: generated })
    const wrong = generateTestCert('other.test')
    wrongCert = wrong.cert
    wrongNameAgent = startFakeAcpAgent({ tls: wrong })
  })

  afterAll(async () => {
    spies.restore()
    // Unset when openssl is missing and the setup failed.
    await agent?.stop()
    await wrongNameAgent?.stop()
  })

  /**
   * The production socket factory, dialling the local server in place of the pinned public IP and
   * trusting the test certificate; `Host`, `serverName` and every other option pass through untouched.
   */
  const toLocal =
    (target: FakeAcpAgent, ca: string): OrgAgentSocketFactory =>
    (url, options) => {
      const local = new URL(url)
      local.hostname = '127.0.0.1'
      local.port = new URL(target.url).port
      return openProbeSocket(local.href, { ...options, tls: { serverName: options.tls!.serverName, ca } })
    }

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

  it('completes the handshake, sending the real host and port, and checking the certificate', async () => {
    const port = new URL(agent.url).port
    const capabilities = await probeOrgAgent(`wss://${hostname}:${port}/acp`, {
      dnsLookup: publicLookup,
      openSocket: toLocal(agent, cert),
    })
    expect(capabilities.protocolVersion).toBe(1)
    expect(agent.handshakes.at(-1)?.headers.get('host')).toBe(`${hostname}:${port}`)
  })

  it('refuses a certificate for another name as unreachable', async () => {
    const port = new URL(wrongNameAgent.url).port
    const failure = await codeOf(
      probeOrgAgent(`wss://${hostname}:${port}/acp`, {
        dnsLookup: publicLookup,
        // Trusted, but issued for another name.
        openSocket: toLocal(wrongNameAgent, wrongCert),
      }),
    )
    expect(failure.code).toBe('ORG_AGENT_UNREACHABLE')
  })
})

/**
 * A WebSocket peer on a raw TCP socket that answers the upgrade, sends one frame that isn't JSON,
 * then keeps streaming and ignores every close frame, as a hostile agent can. `closed` resolves when
 * the client drops the TCP connection.
 */
const startStubbornAgent = async () => {
  const closed = Promise.withResolvers<void>()
  const frame = (text: string) => {
    const payload = Buffer.from(text)
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  let timer: ReturnType<typeof setInterval> | undefined
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data: (socket, chunk) => {
        const request = chunk.toString()
        const key = /sec-websocket-key: (.+)\r\n/i.exec(request)?.[1]
        if (!key) {
          return
        }
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        socket.write(frame('not json'))
        timer = setInterval(() => socket.write(frame('still here')), 5)
      },
      close: () => {
        clearInterval(timer)
        closed.resolve()
      },
    },
  })
  return { url: `ws://127.0.0.1:${server.port}`, closed: closed.promise, stop: () => server.stop(true) }
}

describe('probeOrgAgent against a peer that ignores close frames', () => {
  let spies: ConsoleSpies

  beforeAll(() => {
    spies = setupConsoleSpy()
  })

  afterAll(() => {
    spies.restore()
  })

  it('drops the connection at once on a refusal, so the peer cannot keep streaming', async () => {
    const stubborn = await startStubbornAgent()
    try {
      expect((await codeOf(probeOrgAgent(stubborn.url))).code).toBe('ORG_AGENT_NOT_ACP')
      await stubborn.closed
    } finally {
      stubborn.stop()
    }
  })
})

describe('toOrgAgentCapabilities', () => {
  it('drops an invalid model and keeps the rest', () => {
    const snapshot = toOrgAgentCapabilities(
      { protocolVersion: 2 },
      { models: { currentModelId: 'a', availableModels: [{ modelId: 'a', name: 'A' }, { name: 'No id' }] } },
    )
    expect(snapshot.models).toEqual([{ id: 'a', name: 'A' }])
    expect(snapshot.protocolVersion).toBe(2)
  })
})
