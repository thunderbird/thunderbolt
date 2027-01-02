/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The org agent route over real sockets: Elysia on an ephemeral port, the fake ACP agent behind it,
 * and Bun's WebSocket as the app. Runs in the segregated WebSocket step (see the backend job in
 * ci.yml), on the shared isolated database, so the server's reads never queue behind a test's open
 * transaction.
 */

import { createAuth } from '@/auth/auth'
import { getCorsOriginsList, getSettings } from '@/config/settings'
import { session as sessionTable, user as userTable } from '@/db/auth-schema'
import { inferenceUsage } from '@/db/inference-usage-schema'
import { auditEvent, organization, orgAgent, orgMembership, orgResourceGrant, orgUsageLimit } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import * as acpUsage from '@/inference/acp-usage'
import * as usageLedger from '@/inference/usage-ledger'
import { createAppVersionMiddleware } from '@/middleware/app-version'
import { signTestToken } from '@/test-utils/auth-token'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { createTestApp, pingRoundTrip } from '@/test-utils/e2e'
import {
  fakeAcpDefaultResponder,
  fakeAcpPromptFrames,
  fakeAcpTurnUsage,
  startFakeAcpAgent,
  type FakeAcpAgent,
  type FakeAcpReply,
  type FakeAcpRequest,
} from '@/test-utils/fake-acp-agent'
import { addTestMembership } from '@/test-utils/identity'
import { createGatedAuth } from '@/test-utils/mock-auth'
import { seedLocalGroup } from '@/test-utils/org-groups'
import { usageLimitRefusal, usageLimitRpcCode } from '@shared/usage-limits'
import { encodeWsBearer, wsCarrierSubprotocol } from '@shared/ws-bearer'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { connect as connectTcp } from 'net'
import { Elysia } from 'elysia'
import { ElysiaWS } from 'elysia/ws'
import type { OrgAgentProbeDeps, OrgAgentSocketFactory } from './agent-probe'
import { createOrgAgentWsRoutes } from './agent-ws'
import { createOrgResourceDenialRecorder } from './audit'

const orgId = getCurrentOrganizationId()
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]
const initializeFrame = (id: number) => `{"jsonrpc":"2.0","id":${id},"method":"initialize"}`

type Termination = { code: number; reason: string }

/** Resolves with the socket's close code and reason; an error before any close reads as code 0. */
const termination = (ws: WebSocket): Promise<Termination> =>
  new Promise((resolve) => {
    ws.addEventListener('close', (event: CloseEvent) => resolve({ code: event.code, reason: event.reason }))
    ws.addEventListener('error', () => resolve({ code: 0, reason: '' }))
  })

/** The next message that `accepts`, or a rejection when the socket closes first. */
const nextMessage = (ws: WebSocket, accepts: (message: string) => boolean = () => true): Promise<string> =>
  new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (accepts(String(event.data))) {
        ws.removeEventListener('message', onMessage)
        resolve(String(event.data))
      }
    }
    ws.addEventListener('message', onMessage)
    ws.addEventListener('close', () => reject(new Error('socket closed before message')), { once: true })
  })

const isResponseTo = (id: number) => (message: string) => JSON.parse(message).id === id

const opened = (ws: WebSocket) =>
  new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('close', () => reject(new Error('closed before open')), { once: true })
  })

/** Poll `read` until `done` holds or two seconds pass, for effects that have no event to wait on. */
const waitFor = async <T>(read: () => Promise<T>, done: (value: T) => boolean, until = Date.now() + 2_000) => {
  const value = await read()
  if (done(value) || Date.now() > until) {
    return value
  }
  await Bun.sleep(5)
  return waitFor(read, done, until)
}

const bearerProtocols = (bearer: string) => ['thunderbolt.v1', `thunderbolt.bearer.${encodeWsBearer(bearer)}`]

/** The status line and headers of a raw upgrade request to `url`, offering `protocols` (no header when null). */
const rawHandshake = (url: string, protocols: string | null) => {
  const { port, pathname, search } = new URL(url)
  const lines = [
    `GET ${pathname}${search} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
  ]
  if (protocols !== null) {
    lines.push(`Sec-WebSocket-Protocol: ${protocols}`)
  }
  return new Promise<{ status: number; protocol: string | null }>((resolve, reject) => {
    const socket = connectTcp(Number(port), '127.0.0.1', () => socket.write(`${lines.join('\r\n')}\r\n\r\n`))
    let received = ''
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
      const end = received.indexOf('\r\n\r\n')
      if (end === -1) {
        return
      }
      socket.destroy()
      const [statusLine = '', ...headers] = received.slice(0, end).split('\r\n')
      const protocolHeader = headers.find((line) => line.toLowerCase().startsWith('sec-websocket-protocol:'))
      resolve({
        status: Number(statusLine.split(' ')[1]),
        protocol: protocolHeader ? protocolHeader.slice(protocolHeader.indexOf(':') + 1).trim() : null,
      })
    })
    socket.on('error', reject)
    socket.on('close', () => reject(new Error('closed before the response headers')))
    socket.setTimeout(2_000, () => socket.destroy(new Error('no response headers within two seconds')))
  })
}

const promptFrame = (id: number) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'session/prompt',
    params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'Hi' }] },
  })

const resultFrame = (id: FakeAcpRequest['id']) =>
  JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: fakeAcpTurnUsage } })

describe('WS /v1/org/agents/ws', () => {
  let iso: IsolatedTestDb
  let agent: FakeAcpAgent
  const cleanups: Array<() => Promise<void> | void> = []
  const created = { users: [] as string[], agents: [] as string[] }

  beforeAll(async () => {
    iso = await getSharedIsolatedTestDb()
    agent = startFakeAcpAgent()
  })

  afterAll(async () => {
    await agent.stop()
    await iso.db.delete(orgResourceGrant).where(inArray(orgResourceGrant.resourceId, created.agents))
    await iso.db.delete(orgAgent).where(inArray(orgAgent.id, created.agents))
    await iso.db.delete(inferenceUsage).where(inArray(inferenceUsage.userId, created.users))
    await iso.db.delete(auditEvent).where(inArray(auditEvent.actorId, created.users))
    await iso.db.delete(userTable).where(inArray(userTable.id, created.users))
  })

  afterEach(async () => {
    mock.restore()
    agent.state.respond = fakeAcpDefaultResponder
    for (const cleanup of cleanups.splice(0)) {
      await cleanup()
    }
  })

  /** Answer `session/prompt` with `reply` for this test; every other request as the fake does. */
  const answerPrompts = (reply: (request: FakeAcpRequest) => FakeAcpReply) => {
    agent.state.respond = (request, path) =>
      request.method === 'session/prompt' ? reply(request) : fakeAcpDefaultResponder(request, path)
  }

  /** A signed-in user, by default a member with access alone in a local group of their own. */
  const seedMember = async (options: { member?: boolean } = {}) => {
    const userId = `agent-ws-${crypto.randomUUID()}`
    await iso.db.insert(userTable).values({ id: userId, name: 'Member', email: `${userId}@example.test` })
    created.users.push(userId)
    if (options.member === false) {
      return { userId, groupId: null }
    }
    const membership = await addTestMembership(iso.db, userId)
    const groupId = `group-${userId}`
    await seedLocalGroup(iso.db, groupId, [membership.id])
    return { userId, groupId }
  }

  /** An admin agent on `url`, granted to `groupId` when given. */
  const seedAgent = async (url: string, groupId: string | null, values: { enabled?: boolean } = {}) => {
    const id = `agent-${crypto.randomUUID()}`
    await iso.db.insert(orgAgent).values({ id, orgId, name: id, url, ...values })
    created.agents.push(id)
    if (groupId) {
      await iso.db
        .insert(orgResourceGrant)
        .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId: id, localGroupId: groupId })
    }
    return id
  }

  type RouteOptions = {
    gate?: Promise<unknown>
    database?: IsolatedTestDb['db']
    deps?: OrgAgentProbeDeps
    usageLimitReached?: (userId: string) => Promise<boolean>
  }

  /**
   * Only this route, under `/v1` behind the app version gate with a minimum no client meets, signed in as `userId`
   * once `gate` settles. Returns the URL for an agent and the route's logger.
   */
  const startRoute = async (userId: string, options: RouteOptions = {}) => {
    const auth = createGatedAuth(userId, options.gate ?? Promise.resolve())
    // The access check reads memberships through Better Auth's adapter.
    Object.defineProperty(auth, '$context', { value: createAuth(iso.db).$context })
    const logger = { error: mock((..._entry: unknown[]) => {}) }
    const app = new Elysia({ prefix: '/v1' }).use(createAppVersionMiddleware({ minAppVersion: '99.0.0' })).use(
      createOrgAgentWsRoutes({
        auth,
        database: options.database ?? iso.db,
        recordDenial: createOrgResourceDenialRecorder(iso.db),
        deps: options.deps,
        logger,
        usageLimitReached: options.usageLimitReached,
      }),
    )
    await new Promise<void>((resolve) => app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve()))
    cleanups.push(async () => {
      await Promise.race([app.stop(true), Bun.sleep(500)])
    })
    return { url: (agentId: string) => `ws://127.0.0.1:${app.server?.port}/v1/org/agents/ws?agent=${agentId}`, logger }
  }

  /** The app's socket, carrying headers a client could send: none of them may reach the agent. */
  const connect = (url: string) => {
    const options: Bun.WebSocketOptions = {
      protocols: bearerProtocols('gated-bearer'),
      headers: { cookie: 'member-cookie=1', 'x-member-header': 'member' },
    }
    // Bun's constructor takes headers, which the DOM typing of `WebSocket` in scope doesn't know.
    const client: WebSocket = Reflect.construct(WebSocket, [url, options])
    cleanups.push(() => client.close())
    return client
  }

  /** A granted member, their agent on the fake at `path`, and an open socket to it. */
  const openGranted = async (options: RouteOptions = {}, path = '/acp') => {
    const member = await seedMember()
    const agentId = await seedAgent(`${agent.url}${path}`, member.groupId)
    const route = await startRoute(member.userId, options)
    const client = connect(route.url(agentId))
    await opened(client)
    return { ...member, agentId, client, logger: route.logger }
  }

  /** Send `frame` and wait for the response with `id`. */
  const request = async (client: WebSocket, id: number, frame: string) => {
    const reply = nextMessage(client, isResponseTo(id))
    client.send(frame)
    return reply
  }

  /** The full app, listening, with a real signed-in user. */
  const startFullApp = async () => {
    const handle = await createTestApp({ database: iso.db })
    await new Promise<void>((resolve) => handle.app.listen({ port: 0, hostname: '127.0.0.1' }, () => resolve()))
    cleanups.push(async () => {
      await Promise.race([handle.app.stop(), Bun.sleep(500)])
    })
    const [{ id: userId }] = await iso.db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.email, handle.email))
    created.users.push(userId)
    return {
      ...handle,
      userId,
      url: (agentId: string) => `ws://127.0.0.1:${handle.app.server?.port}/v1/org/agents/ws?agent=${agentId}`,
    }
  }

  const usageRows = (userId: string) => iso.db.select().from(inferenceUsage).where(eq(inferenceUsage.userId, userId))

  const denials = (userId: string) =>
    iso.db
      .select({ reason: auditEvent.reason, targetType: auditEvent.targetType, targetId: auditEvent.targetId })
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'org_resource.access_denied'), eq(auditEvent.actorId, userId)))

  /** The user's refusals, once at least one is written: the route records them after the close. */
  const recordedDenials = (userId: string) =>
    waitFor(
      () => denials(userId),
      (rows) => rows.length > 0,
    )

  /** The user's usage rows, once at least `count` are written: metering is not awaited. */
  const recordedUsage = (userId: string, count = 1) =>
    waitFor(
      () => usageRows(userId),
      (rows) => rows.length >= count,
    )

  describe('a granted member', () => {
    it("reaches the agent at its stored path, sending requests as text and the agent's replies byte for byte", async () => {
      const raw = '{"jsonrpc":"2.0",  "id":1, "result":{"protocolVersion":1}}'
      agent.state.respond = () => ({ frames: [raw] })
      const handshakes = agent.handshakes.length
      const frames = agent.frames.length
      const { client } = await openGranted({}, '/team/acp-agent')

      expect(client.protocol).toBe('thunderbolt.v1')
      const sent = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}'
      expect(await request(client, 1, sent)).toBe(raw)
      expect(agent.frames.slice(frames)).toEqual([{ text: sent, binary: false }])

      const [handshake] = agent.handshakes.slice(handshakes)
      expect(handshake.path).toBe('/team/acp-agent')
      for (const header of ['authorization', 'cookie', 'x-member-header', 'sec-websocket-protocol']) {
        expect(handshake.headers.get(header)).toBeNull()
      }
    })

    it('lets the upgrade through a version gate no client meets, without X-App-Version', async () => {
      const { client } = await openGranted()
      expect(JSON.parse(await request(client, 1, initializeFrame(1))).id).toBe(1)
    })

    it("dials the pinned address with the host and port, the real name for TLS, and nothing of the member's", async () => {
      const dialed: Parameters<OrgAgentSocketFactory>[] = []
      const openSocket: OrgAgentSocketFactory = (url, options) => {
        dialed.push([url, options])
        return new WebSocket(`${agent.url}/acp`)
      }
      const member = await seedMember()
      const agentId = await seedAgent('wss://agent.example.test:8443/acp', member.groupId)
      const route = await startRoute(member.userId, { deps: { dnsLookup: publicLookup, openSocket } })
      const client = connect(route.url(agentId))
      await opened(client)

      expect(JSON.parse(await request(client, 1, initializeFrame(1))).id).toBe(1)
      expect(dialed).toEqual([
        [
          'wss://93.184.216.34:8443/acp',
          {
            headers: { Host: 'agent.example.test:8443' },
            tls: { serverName: 'agent.example.test' },
            perMessageDeflate: false,
          },
        ],
      ])
    })

    it('offers the agent no compression', async () => {
      const handshakes = agent.handshakes.length
      const { client } = await openGranted()
      await request(client, 1, initializeFrame(1))
      expect(agent.handshakes[handshakes].headers.get('sec-websocket-extensions')).toBeNull()
    })

    it('passes frames sent before the dial on in order, as text, once the agent is open', async () => {
      const member = await seedMember()
      const agentId = await seedAgent(`${agent.url}/acp`, member.groupId)
      const gate = Promise.withResolvers<void>()
      const route = await startRoute(member.userId, { gate: gate.promise })
      const frames = agent.frames.length
      const client = connect(route.url(agentId))
      await opened(client)
      const second = nextMessage(client, isResponseTo(2))
      client.send(initializeFrame(1))
      client.send(initializeFrame(2))
      await pingRoundTrip(client)
      gate.resolve()
      await second
      expect(agent.frames.slice(frames)).toEqual([
        { text: initializeFrame(1), binary: false },
        { text: initializeFrame(2), binary: false },
      ])
    })

    it('closes 1002 on plain text or a JSON scalar, which never reach the agent', async () => {
      for (const frame of ['plain text', '1e309', '"text"']) {
        const { client } = await openGranted({}, '/scalars')
        const frames = agent.frames.length
        const ended = termination(client)
        client.send(frame)
        expect((await ended).code).toBe(1002)
        expect(agent.frames.length).toBe(frames)
      }
    })

    it('forwards a parsed object that carries its own toString field', async () => {
      const { client } = await openGranted({}, '/to-string')
      const frames = agent.frames.length
      const frame = JSON.stringify({ jsonrpc: '2.0', method: 'x/extension', params: {}, toString: 1 })
      client.send(frame)
      const received = await waitFor(
        async () => agent.frames.slice(frames),
        (sent) => sent.length >= 1,
      )
      expect(received.map((sent) => JSON.parse(sent.text))).toEqual([JSON.parse(frame)])
    })
  })

  describe('the handshake', () => {
    const bearer = `thunderbolt.bearer.${encodeWsBearer('gated-bearer')}`

    it('selects only the carrier, even when it comes after another offer', async () => {
      const route = await startRoute('handshake-user')
      expect(await rawHandshake(route.url('any'), `chat, thunderbolt.v1, ${bearer}`)).toEqual({
        status: 101,
        protocol: 'thunderbolt.v1',
      })
    })

    it.each([
      ['alone', bearer],
      ['beside another offer', `chat, ${bearer}`],
    ])('refuses a bearer offered without the carrier, %s, before upgrading', async (_, protocols) => {
      const route = await startRoute('handshake-user')
      const response = await rawHandshake(route.url('any'), protocols)
      expect(response.status).toBe(400)
      expect(response.protocol).toBeNull()
    })

    it('still upgrades a request with no bearer, which then closes unauthorized', async () => {
      const route = await startRoute('handshake-user')
      expect((await rawHandshake(route.url('any'), null)).status).toBe(101)
    })
  })

  describe('refusals', () => {
    /** Open a socket for `userId` to `agentId`; how it ended, and whether the fake was dialed. */
    const refusal = async (userId: string, agentId: string, options: RouteOptions = {}) => {
      const handshakes = agent.handshakes.length
      const route = await startRoute(userId, options)
      const ended = await termination(connect(route.url(agentId)))
      return { ...ended, dialed: agent.handshakes.length > handshakes }
    }

    it.each([
      ['no bearer', [] as string[]],
      ['a garbage bearer', bearerProtocols('not-a-real.signed-token')],
    ])('closes 4001 with %s, dialing nothing', async (_case, protocols) => {
      const app = await startFullApp()
      const agentId = await seedAgent(`${agent.url}/acp`, null)
      const handshakes = agent.handshakes.length
      expect(await termination(new WebSocket(app.url(agentId), protocols))).toEqual({
        code: 4001,
        reason: 'unauthorized',
      })
      expect(agent.handshakes.length).toBe(handshakes)
    })

    it('closes 4001 for an anonymous user, dialing nothing', async () => {
      const app = await startFullApp()
      const userId = `anon-${crypto.randomUUID()}`
      const token = `anon-session-${crypto.randomUUID()}`
      await iso.db
        .insert(userTable)
        .values({ id: userId, name: 'Anon', email: `${userId}@anon.test`, isAnonymous: true })
      created.users.push(userId)
      await iso.db
        .insert(sessionTable)
        .values({ id: `session-${userId}`, token, userId, expiresAt: new Date(Date.now() + 60 * 60 * 1000) })
      const agentId = await seedAgent(`${agent.url}/acp`, null)
      const handshakes = agent.handshakes.length
      const client = new WebSocket(app.url(agentId), bearerProtocols(signTestToken(token)))
      expect(await termination(client)).toEqual({ code: 4001, reason: 'unauthorized' })
      expect(agent.handshakes.length).toBe(handshakes)
    })

    it('refuses an agent with no grant for the member, and records it', async () => {
      const member = await seedMember()
      const agentId = await seedAgent(`${agent.url}/acp`, null)
      expect(await refusal(member.userId, agentId)).toEqual({ code: 4003, reason: 'forbidden', dialed: false })
      expect(await recordedDenials(member.userId)).toEqual([
        { reason: 'NOT_GRANTED', targetType: 'org_agent', targetId: agentId },
      ])
    })

    it('refuses a turned-off agent, and records it', async () => {
      const member = await seedMember()
      const agentId = await seedAgent(`${agent.url}/acp`, member.groupId, { enabled: false })
      expect(await refusal(member.userId, agentId)).toMatchObject({ code: 4003, dialed: false })
      expect(await recordedDenials(member.userId)).toEqual([
        { reason: 'DISABLED', targetType: 'org_agent', targetId: agentId },
      ])
    })

    it('refuses a signed-in user who is not a member, and records it', async () => {
      const outsider = await seedMember({ member: false })
      const agentId = await seedAgent(`${agent.url}/acp`, null)
      expect(await refusal(outsider.userId, agentId)).toMatchObject({ code: 4003, dialed: false })
      expect(await recordedDenials(outsider.userId)).toEqual([
        { reason: 'NO_ACCESS', targetType: 'org_agent', targetId: agentId },
      ])
    })

    it('refuses a removed agent, an unknown id and a Haystack pipeline as deleted', async () => {
      const member = await seedMember()
      const removed = await seedAgent(`${agent.url}/acp`, member.groupId)
      await iso.db.update(orgAgent).set({ deletedAt: new Date() }).where(eq(orgAgent.id, removed))
      const pipeline = `pipeline-${crypto.randomUUID()}`
      await iso.db.insert(orgAgent).values({
        id: pipeline,
        orgId,
        name: 'Pipeline',
        url: `${agent.url}/acp`,
        origin: 'deployment',
        deploymentKey: pipeline,
      })
      created.agents.push(pipeline)
      const unknown = `missing-${crypto.randomUUID()}`

      for (const agentId of [removed, unknown, pipeline]) {
        expect(await refusal(member.userId, agentId)).toMatchObject({ code: 4003, dialed: false })
      }
      const rows = await waitFor(
        () => denials(member.userId),
        (found) => found.length === 3,
      )
      expect(rows.map((row) => [row.reason, row.targetId]).sort()).toEqual(
        [removed, unknown, pipeline].map((id) => ['DELETED', id]).sort(),
      )
    })

    it('refuses a missing or overlong id without recording it', async () => {
      const member = await seedMember()
      expect(await refusal(member.userId, 'x'.repeat(256))).toMatchObject({ code: 4003, dialed: false })
      expect(await refusal(member.userId, '')).toMatchObject({ code: 4003, dialed: false })
      // A recorded refusal shows within a few milliseconds, as the tests above wait for.
      await Bun.sleep(100)
      expect(await denials(member.userId)).toEqual([])
    })

    it("does not read another org's agent with the same id", async () => {
      const member = await seedMember()
      const otherOrg = `org-${crypto.randomUUID()}`
      await iso.db.insert(organization).values({ id: otherOrg, name: 'Other', slug: otherOrg })
      const agentId = `agent-${crypto.randomUUID()}`
      await iso.db.insert(orgAgent).values({ id: agentId, orgId: otherOrg, name: 'Elsewhere', url: `${agent.url}/acp` })
      try {
        expect(await refusal(member.userId, agentId)).toMatchObject({ code: 4003, dialed: false })
        expect(await recordedDenials(member.userId)).toEqual([
          { reason: 'DELETED', targetType: 'org_agent', targetId: agentId },
        ])
      } finally {
        await iso.db.delete(orgAgent).where(eq(orgAgent.id, agentId))
        await iso.db.delete(organization).where(eq(organization.id, otherOrg))
      }
    })

    it('closes 1013 when the access lookup throws, dialing nothing', async () => {
      const member = await seedMember()
      const agentId = await seedAgent(`${agent.url}/acp`, member.groupId)
      const failing: IsolatedTestDb['db'] = Object.create(iso.db, {
        select: {
          value: () => {
            throw new Error('database down')
          },
        },
      })
      expect(await refusal(member.userId, agentId, { database: failing })).toEqual({
        code: 1013,
        reason: 'unavailable',
        dialed: false,
      })
    })

    it('closes 1011 for a stored name that resolves to a private address, dialing nothing', async () => {
      const member = await seedMember()
      const agentId = await seedAgent('wss://agent.example.test/acp', member.groupId)
      const openSocket = mock<OrgAgentSocketFactory>(() => new WebSocket(`${agent.url}/acp`))
      const ended = await refusal(member.userId, agentId, {
        deps: { dnsLookup: async () => [{ address: '10.0.0.1', family: 4 }], openSocket },
      })
      expect(ended).toMatchObject({ code: 1011, dialed: false })
      expect(ended.reason).not.toContain('agent.example.test')
      expect(ended.reason).not.toContain('10.0.0.1')
      expect(openSocket).not.toHaveBeenCalled()
    })

    it('closes 1011 for a stored URL that no longer passes the URL rules, dialing nothing', async () => {
      const member = await seedMember()
      const agentId = await seedAgent('https://agent.example.test/acp', member.groupId)
      const openSocket = mock<OrgAgentSocketFactory>(() => new WebSocket(`${agent.url}/acp`))
      const ended = await refusal(member.userId, agentId, { deps: { dnsLookup: publicLookup, openSocket } })
      expect(ended.code).toBe(1011)
      expect(openSocket).not.toHaveBeenCalled()
    })

    it('closes 1013 when the name does not resolve, the agent refuses, or the dial times out', async () => {
      const member = await seedMember()
      const unresolved = await seedAgent('wss://agent.example.test/acp', member.groupId)
      const closed = startFakeAcpAgent()
      const refusedUrl = `${closed.url}/acp`
      await closed.stop()
      const refused = await seedAgent(refusedUrl, member.groupId)
      const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
      cleanups.push(() => silent.stop(true))
      const slow = await seedAgent(`ws://127.0.0.1:${silent.port}/acp`, member.groupId)

      const failures = [
        await refusal(member.userId, unresolved, {
          deps: {
            dnsLookup: async () => {
              throw new Error('getaddrinfo ENOTFOUND agent.example.test')
            },
          },
        }),
        await refusal(member.userId, refused),
        await refusal(member.userId, slow, { deps: { timeoutMs: 100 } }),
      ]
      for (const ended of failures) {
        expect(ended.code).toBe(1013)
        for (const detail of ['agent.example.test', '127.0.0.1', new URL(refusedUrl).port, String(silent.port)]) {
          expect(ended.reason).not.toContain(detail)
        }
      }
    })
  })

  describe('exits', () => {
    it('dials nothing when the app leaves during the name lookup', async () => {
      const member = await seedMember()
      const agentId = await seedAgent('wss://agent.example.test/acp', member.groupId)
      const lookupStarted = Promise.withResolvers<void>()
      const lookup = Promise.withResolvers<{ address: string; family: number }[]>()
      const openSocket = mock<OrgAgentSocketFactory>(() => new WebSocket(`${agent.url}/acp`))
      const route = await startRoute(member.userId, {
        deps: {
          dnsLookup: () => {
            lookupStarted.resolve()
            return lookup.promise
          },
          openSocket,
        },
      })
      const client = connect(route.url(agentId))
      await lookupStarted.promise
      const ended = termination(client)
      client.close()
      await ended
      // The server can run its close handler after the client sees the close, with no event to wait on.
      await Bun.sleep(50)
      lookup.resolve(await publicLookup())
      await Bun.sleep(50)
      expect(openSocket).not.toHaveBeenCalled()
    })

    it("closes the agent's socket when the app leaves while it is still connecting", async () => {
      const member = await seedMember()
      const connected = Promise.withResolvers<void>()
      const dropped = Promise.withResolvers<void>()
      const silent = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { open: () => connected.resolve(), data: () => {}, close: () => dropped.resolve() },
      })
      cleanups.push(() => silent.stop(true))
      const agentId = await seedAgent(`ws://127.0.0.1:${silent.port}/acp`, member.groupId)
      const route = await startRoute(member.userId)
      const client = connect(route.url(agentId))
      await connected.promise
      client.close()
      await dropped.promise
    })

    it("closes the agent's socket when the app leaves an open connection", async () => {
      const { client } = await openGranted({}, '/exit-open')
      await request(client, 1, initializeFrame(1))
      const closes = agent.waitForClose('/exit-open')
      client.close()
      await closes
    })

    /** Grant a signed-in member access to the fake agent at this path. */
    const grantAccess = async (path: string) => {
      const app = await startFullApp()
      const [membership] = await iso.db
        .select({ id: orgMembership.id })
        .from(orgMembership)
        .where(eq(orgMembership.userId, app.userId))
      await seedLocalGroup(iso.db, `group-${app.userId}`, [membership.id])
      const agentId = await seedAgent(`${agent.url}${path}`, `group-${app.userId}`)
      return { url: app.url(agentId), bearerToken: app.bearerToken }
    }

    it('accepts a session cookie from an allowed origin without forwarding it to the agent', async () => {
      const { url, bearerToken } = await grantAccess('/cookie')
      const { authCookies } = await createAuth(iso.db).$context
      const options: Bun.WebSocketOptions = {
        protocols: [wsCarrierSubprotocol],
        headers: {
          origin: getCorsOriginsList(getSettings())[0],
          cookie: `${authCookies.sessionToken.name}=${encodeURIComponent(bearerToken)}`,
        },
      }
      const client: WebSocket = Reflect.construct(WebSocket, [url, options])
      cleanups.push(() => client.close())
      await opened(client)
      expect(JSON.parse(await request(client, 1, initializeFrame(1))).result.protocolVersion).toBe(1)
      expect(client.protocol).toBe(wsCarrierSubprotocol)
      expect(agent.handshakes.at(-1)?.headers.get('cookie')).toBeNull()
    })

    /** Open the agent socket with a bearer and return a way to revoke its session. */
    const openRevocable = async (path: string) => {
      const { url, bearerToken } = await grantAccess(path)
      const client = new WebSocket(url, bearerProtocols(bearerToken))
      cleanups.push(() => client.close())
      await opened(client)
      await request(client, 1, initializeFrame(1))
      const revoke = async () => {
        await iso.db.delete(sessionTable).where(eq(sessionTable.token, bearerToken.split('.')[0]))
        return Date.now()
      }
      return { client, revoke }
    }

    it('closes the app and the agent within five seconds of a revoked session, while the member stays idle', async () => {
      const streaming = Promise.withResolvers<void>()
      answerPrompts((request) => {
        streaming.resolve()
        return { stream: Array(100).fill(fakeAcpPromptFrames(request)[0]), everyMs: 100 }
      })
      const { client, revoke } = await openRevocable('/revoked-streaming')
      const ended = termination(client)
      const closes = agent.waitForClose('/revoked-streaming')
      client.send(promptFrame(2))
      await streaming.promise
      await nextMessage(client)

      const revokedAt = await revoke()
      expect((await ended).code).toBe(4001)
      await closes
      expect(Date.now() - revokedAt).toBeLessThan(5_500)
    }, 15_000)

    it("closes on the member's next frame once the session check is no longer cached, before the poll", async () => {
      const { client, revoke } = await openRevocable('/revoked-frame')
      const ended = termination(client)
      const closes = agent.waitForClose('/revoked-frame')

      const revokedAt = await revoke()
      // A good session check is reused for a second; the poll runs every five.
      await Bun.sleep(1_100)
      client.send(initializeFrame(2))
      expect((await ended).code).toBe(4001)
      await closes
      expect(Date.now() - revokedAt).toBeLessThan(3_000)
    }, 15_000)

    it('closes 1009 for JSON over the limit, and 4008 when frames sent before the dial overflow the queue', async () => {
      const { client } = await openGranted()
      await request(client, 1, initializeFrame(1))
      const tooDeep = termination(client)
      client.send('['.repeat(256) + '0' + ']'.repeat(256))
      expect((await tooDeep).code).toBe(1009)

      const member = await seedMember()
      const agentId = await seedAgent(`${agent.url}/acp`, member.groupId)
      const gate = Promise.withResolvers<void>()
      const route = await startRoute(member.userId, { gate: gate.promise })
      const early = connect(route.url(agentId))
      await opened(early)
      const overflow = termination(early)
      // One past the 64-frame queue.
      for (const id of Array.from({ length: 65 }, (_, i) => i)) {
        early.send(initializeFrame(id))
      }
      expect((await overflow).code).toBe(4008)
      gate.resolve()
    })

    it("refuses the app's binary frames", async () => {
      const { client } = await openGranted()
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const ended = termination(client)
      client.send(new Uint8Array([123, 125]))
      expect((await ended).code).toBe(1009)
      expect(agent.frames.length).toBe(frames)
    })

    it("passes the agent's close code on, and never logs its reason", async () => {
      answerPrompts(() => ({ close: { code: 4321, reason: 'agent secret reason' } }))
      const consoleSpies = [spyOn(console, 'error'), spyOn(console, 'warn'), spyOn(console, 'log')]
      const { client, logger } = await openGranted()
      const ended = termination(client)
      client.send(promptFrame(1))
      expect((await ended).code).toBe(4321)
      const logged = JSON.stringify([logger.error, ...consoleSpies].map((spy) => spy.mock.calls))
      expect(logged).not.toContain('agent secret reason')
    })
  })

  describe('usage', () => {
    it('records a turn as an agent row for the member, after passing the result on', async () => {
      const { client, userId, agentId } = await openGranted()
      expect(JSON.parse(await request(client, 1, promptFrame(1))).result.usage).toEqual(fakeAcpTurnUsage)
      expect(await recordedUsage(userId)).toEqual([
        expect.objectContaining({
          userId,
          provider: 'agent',
          model: agentId,
          promptTokens: 3725,
          completionTokens: 29,
          totalTokens: 3754,
        }),
      ])
    })

    it('records two results as two rows, and nothing for a streamed chunk that names stopReason', async () => {
      answerPrompts((request) => ({
        frames: [
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'fake-session',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '"stopReason"' } },
            },
          }),
          resultFrame(request.id),
        ],
      }))
      const { client, userId } = await openGranted()
      await request(client, 1, promptFrame(1))
      await request(client, 2, promptFrame(2))
      expect(await recordedUsage(userId, 2)).toHaveLength(2)
      await Bun.sleep(50)
      expect(await usageRows(userId)).toHaveLength(2)
    })

    it("closes 1011 on the agent's binary frame, which never reaches the app or the ledger", async () => {
      answerPrompts((request) => ({ frames: [new TextEncoder().encode(resultFrame(request.id))] }))
      const { client, userId } = await openGranted({}, '/binary-frame')
      const messages: string[] = []
      client.addEventListener('message', (event: MessageEvent) => messages.push(String(event.data)))
      const ended = termination(client)
      const closes = agent.waitForClose('/binary-frame')
      client.send(promptFrame(1))
      expect((await ended).code).toBe(1011)
      await closes
      expect(messages).toEqual([])
      expect(await usageRows(userId)).toEqual([])
    })

    /** Make Bun answer `status` for the result frame: 0 drops it undelivered, -1 queues it and still delivers. */
    const forceResultSendStatus = (status: 0 | -1) => {
      const send = ElysiaWS.prototype.send
      spyOn(ElysiaWS.prototype, 'send').mockImplementation(function (this: ElysiaWS, data, compress) {
        if (!String(data).includes('"stopReason"')) {
          return send.call(this, data, compress)
        }
        if (status === -1) {
          send.call(this, data, compress)
        }
        return status
      })
    }

    it('closes both sockets, recording nothing, when Bun drops a result on an open connection', async () => {
      const record = spyOn(usageLedger, 'recordAgentUsage')
      forceResultSendStatus(0)
      const { client, userId } = await openGranted({}, '/dropped-result')
      const ended = termination(client)
      const closes = agent.waitForClose('/dropped-result')
      client.send(promptFrame(1))
      expect(await ended).toEqual({ code: 1013, reason: 'app not reading' })
      await closes
      expect(record).not.toHaveBeenCalled()
      expect(await usageRows(userId)).toEqual([])
    })

    it('records a result that Bun queued under backpressure', async () => {
      const record = spyOn(usageLedger, 'recordAgentUsage')
      forceResultSendStatus(-1)
      const { client, userId } = await openGranted()
      await request(client, 1, promptFrame(1))
      expect(record).toHaveBeenCalledTimes(1)
      expect(await recordedUsage(userId)).toHaveLength(1)
    })

    it('passes the next result on while the previous write is still pending', async () => {
      const held = Promise.withResolvers<'inserted'>()
      const record = spyOn(usageLedger, 'recordAgentUsage').mockImplementation(() => held.promise)
      const { client } = await openGranted()
      await request(client, 1, promptFrame(1))
      expect(JSON.parse(await request(client, 2, promptFrame(2))).result.usage).toEqual(fakeAcpTurnUsage)
      expect(record).toHaveBeenCalledTimes(2)
      held.resolve('inserted')
    })

    it.each([
      [
        'a write that throws at once',
        () =>
          spyOn(usageLedger, 'recordAgentUsage').mockImplementation(() => {
            throw new Error('secret failure text')
          }),
      ],
      [
        'a write that rejects',
        () => spyOn(usageLedger, 'recordAgentUsage').mockRejectedValue(new Error('secret failure text')),
      ],
      [
        'an observer that throws',
        () =>
          spyOn(acpUsage, 'observeAgentUsage').mockImplementation(() => {
            throw new Error('secret failure text')
          }),
      ],
    ])('keeps the connection on %s, logging a fixed event with only the error name', async (_case, fail) => {
      fail()
      const { client, logger } = await openGranted()
      expect(JSON.parse(await request(client, 1, promptFrame(1))).result.usage).toEqual(fakeAcpTurnUsage)
      await waitFor(
        async () => logger.error.mock.calls.length,
        (count) => count > 0,
      )
      expect(JSON.parse(await request(client, 2, initializeFrame(2))).id).toBe(2)
      // The observer runs on every frame, so it can fail more than once; every entry is the fixed one.
      expect(new Set(logger.error.mock.calls.map((call) => JSON.stringify(call)))).toEqual(
        new Set([
          JSON.stringify([
            { event: 'org_agent_usage_record_failed', errorName: 'Error' },
            'org agent usage not recorded',
          ]),
        ]),
      )
    })
  })

  describe('the usage limit', () => {
    /** Put the member's group at a one-cent limit with a cent already spent this month. */
    const reachLimit = async (userId: string, groupId: string | null) => {
      await iso.db
        .insert(orgUsageLimit)
        .values({ id: crypto.randomUUID(), orgId, localGroupId: groupId, monthlyLimitCents: 1 })
      cleanups.push(async () => {
        await iso.db.delete(orgUsageLimit).where(eq(orgUsageLimit.localGroupId, groupId!))
      })
      await iso.db.insert(inferenceUsage).values({
        id: crypto.randomUUID(),
        userId,
        provider: 'agent',
        model: 'another-agent',
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costNanoUsd: 10_000_000n,
      })
    }

    const limitError = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: usageLimitRpcCode, message: 'Monthly usage limit reached', data: usageLimitRefusal },
      })

    const promptsSeen = (since: number) =>
      agent.frames.slice(since).filter((frame) => frame.text.includes('session/prompt'))

    it('answers a prompt over the limit itself, keeps the socket open, and the agent never sees it', async () => {
      const { client, userId, groupId } = await openGranted()
      await reachLimit(userId, groupId)
      const frames = agent.frames.length

      expect(await request(client, 1, promptFrame(1))).toBe(limitError(1))
      expect(JSON.parse(await request(client, 2, initializeFrame(2))).id).toBe(2)
      expect(promptsSeen(frames)).toEqual([])
      expect(client.readyState).toBe(WebSocket.OPEN)
    })

    it('refuses an over-limit prompt with a null id, and drops one with no id', async () => {
      const { client } = await openGranted({ usageLimitReached: async () => true })
      const frames = agent.frames.length
      const reply = nextMessage(client)
      client.send(JSON.stringify({ ...JSON.parse(promptFrame(1)), id: null }))

      expect(JSON.parse(await reply)).toEqual(JSON.parse(limitError(1).replace('"id":1', '"id":null')))
      const { id: _id, ...notification } = JSON.parse(promptFrame(2))
      client.send(JSON.stringify(notification))
      expect(JSON.parse(await request(client, 3, initializeFrame(3))).id).toBe(3)
      expect(promptsSeen(frames)).toEqual([])
    })

    it('closes 1002 on a batch frame, which never reaches the agent, even with a prompt inside', async () => {
      const { client } = await openGranted({ usageLimitReached: async () => true })
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const ended = termination(client)
      client.send(`[${promptFrame(2)}]`)

      expect((await ended).code).toBe(1002)
      expect(agent.frames.length).toBe(frames)
    })

    it('closes 1002 on a frame of two JSON lines or a string holding them, so a prompt cannot hide in either', async () => {
      const twoLines = `${promptFrame(2)}\n{}`
      for (const frame of [twoLines, JSON.stringify(twoLines)]) {
        const { client } = await openGranted({ usageLimitReached: async () => true })
        await request(client, 1, initializeFrame(1))
        const frames = agent.frames.length
        const ended = termination(client)
        client.send(frame)
        expect((await ended).code).toBe(1002)
        expect(agent.frames.length).toBe(frames)
      }
    })

    it('relays an object sent over several lines on one line', async () => {
      const { client } = await openGranted()
      const frames = agent.frames.length
      client.send(` ${JSON.stringify(JSON.parse(initializeFrame(1)), null, 2)}`)
      const received = await waitFor(
        async () => agent.frames.slice(frames),
        (sent) => sent.length >= 1,
      )
      expect(received.map((sent) => sent.text)).toEqual([JSON.stringify(JSON.parse(initializeFrame(1)))])
    })

    it('refuses a prompt queued before the agent opened, passing the frames around it on', async () => {
      const member = await seedMember()
      await reachLimit(member.userId, member.groupId)
      const agentId = await seedAgent(`${agent.url}/acp`, member.groupId)
      const gate = Promise.withResolvers<void>()
      const route = await startRoute(member.userId, { gate: gate.promise })
      const frames = agent.frames.length
      const client = connect(route.url(agentId))
      await opened(client)
      const refused = nextMessage(client, isResponseTo(2))
      const after = nextMessage(client, isResponseTo(3))
      client.send(initializeFrame(1))
      client.send(promptFrame(2))
      client.send(initializeFrame(3))
      await pingRoundTrip(client)
      gate.resolve()

      expect(await refused).toBe(limitError(2))
      await after
      expect(agent.frames.slice(frames).map((frame) => frame.text)).toEqual([initializeFrame(1), initializeFrame(3)])
    })

    it('keeps a cancel sent during the prompt lookup behind the prompt', async () => {
      const lookup = Promise.withResolvers<boolean>()
      const { client } = await openGranted({ usageLimitReached: () => lookup.promise })
      const frames = agent.frames.length
      const cancelFrame = '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"fake-session"}}'
      client.send(promptFrame(1))
      client.send(cancelFrame)
      await pingRoundTrip(client)
      lookup.resolve(false)

      const received = await waitFor(
        async () => agent.frames.slice(frames).map((frame) => frame.text),
        (texts) => texts.length >= 2,
      )
      expect(received).toEqual([promptFrame(1), cancelFrame])
    })

    /** An initialize request carrying `bytes` of padding. */
    const paddedFrame = (id: number, bytes: number) =>
      JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { pad: 'x'.repeat(bytes) } })

    it('closes 4008 when more than 64 frames wait behind a prompt lookup, passing none of them on', async () => {
      const lookup = Promise.withResolvers<boolean>()
      const { client } = await openGranted({ usageLimitReached: () => lookup.promise })
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const ended = termination(client)
      client.send(promptFrame(2))
      // One past the 64 frames allowed to wait.
      for (const id of Array.from({ length: 65 }, (_, i) => i + 3)) {
        client.send(initializeFrame(id))
      }

      expect((await ended).code).toBe(4008)
      lookup.resolve(false)
      await Bun.sleep(100)
      expect(agent.frames.length).toBe(frames)
    })

    it('closes 4008 when the frames waiting behind a prompt lookup pass 256 KiB, but not for one large frame', async () => {
      const lookup = Promise.withResolvers<boolean>()
      const { client } = await openGranted({ usageLimitReached: () => lookup.promise })
      expect(JSON.parse(await request(client, 1, paddedFrame(1, 300 * 1024))).id).toBe(1)
      const frames = agent.frames.length
      const ended = termination(client)
      client.send(promptFrame(2))
      // Frame 5 takes the one uncharged slot, so frame 6 is the one that pushes the charged bytes past 256 KiB.
      for (const id of [3, 4, 5, 6]) {
        client.send(paddedFrame(id, 100 * 1024))
      }

      expect((await ended).code).toBe(4008)
      lookup.resolve(false)
      await Bun.sleep(100)
      expect(agent.frames.length).toBe(frames)
    })

    it('forwards a large frame and the cancel after it, in order, while a prompt lookup is pending', async () => {
      const lookup = Promise.withResolvers<boolean>()
      const { client } = await openGranted({ usageLimitReached: () => lookup.promise })
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const cancelFrame = '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"fake-session"}}'
      client.send(promptFrame(2))
      client.send(paddedFrame(3, 300 * 1024))
      client.send(cancelFrame)
      await pingRoundTrip(client)
      lookup.resolve(false)

      const received = await waitFor(
        async () => agent.frames.slice(frames).map((frame) => frame.text),
        (texts) => texts.length >= 3,
      )
      expect(received).toEqual([promptFrame(2), paddedFrame(3, 300 * 1024), cancelFrame])
    })

    it('forwards a cancel and the large frame after it, in order, while a prompt lookup is pending', async () => {
      const lookup = Promise.withResolvers<boolean>()
      const { client } = await openGranted({ usageLimitReached: () => lookup.promise })
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const cancelFrame = '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"fake-session"}}'
      client.send(promptFrame(2))
      client.send(cancelFrame)
      client.send(paddedFrame(3, 300 * 1024))
      await pingRoundTrip(client)
      lookup.resolve(false)

      const received = await waitFor(
        async () => agent.frames.slice(frames).map((frame) => frame.text),
        (texts) => texts.length >= 3,
      )
      expect(received).toEqual([promptFrame(2), cancelFrame, paddedFrame(3, 300 * 1024)])
    })

    it('lets a later large frame wait over the byte budget once the earlier one has had its turn', async () => {
      const lookups = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()]
      const pendingLookups = [...lookups]
      const { client } = await openGranted({ usageLimitReached: () => pendingLookups.shift()!.promise })
      await request(client, 1, initializeFrame(1))
      const frames = agent.frames.length
      const delivered = (count: number) =>
        waitFor(
          async () => agent.frames.slice(frames).map((frame) => frame.text),
          (texts) => texts.length >= count,
        )
      for (const [round, lookup] of lookups.entries()) {
        client.send(promptFrame(10 + round))
        client.send(paddedFrame(20 + round, 300 * 1024))
        await pingRoundTrip(client)
        lookup.resolve(false)
        await delivered(2 * (round + 1))
      }

      expect(await delivered(4)).toEqual([
        promptFrame(10),
        paddedFrame(20, 300 * 1024),
        promptFrame(11),
        paddedFrame(21, 300 * 1024),
      ])
    })

    it('answers the prompt with an internal error when the lookup throws, logging only the error name', async () => {
      const { client, logger } = await openGranted({
        usageLimitReached: () => Promise.reject(new Error('secret failure text')),
      })
      const frames = agent.frames.length

      expect(JSON.parse(await request(client, 1, promptFrame(1))).error.code).toBe(-32603)
      expect(promptsSeen(frames)).toEqual([])
      expect(logger.error).toHaveBeenCalledWith(
        { event: 'org_agent_usage_limit_lookup_failed', errorName: 'Error' },
        'org agent usage limit lookup failed',
      )
      expect(JSON.parse(await request(client, 2, initializeFrame(2))).id).toBe(2)
    })
  })
})
