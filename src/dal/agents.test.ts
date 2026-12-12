/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { agentsSystemTable, agentsTable, chatThreadsTable, orgAgentsTable } from '@/db/tables'
import { builtInAgent } from '@/defaults/agents'
import { HttpError, type HttpClient, type ResponsePromise } from '@/lib/http'
import { refreshSystemAgents } from '@/db/seeding/seed-agents'
import { clearAdapterCache, getOrConnectAdapter } from '@/acp/adapter-cache'
import type { AgentAdapter } from '@/types/acp'
import type { AgentDiscoveryResponse, CustomAgentType } from '@shared/acp-types'
import { eq } from 'drizzle-orm'
import { nowIso } from '@/lib/utils'
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import {
  composeAllAgents,
  createAgent,
  deleteAgent,
  getAgentSecrets,
  isAgentActive,
  loadAllAgents,
  setAgentSecrets,
  updateAgent,
} from './agents'
import { getChatThread } from './chat-threads'
import { orgRowToAgent } from './org-agents'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'
import type { Agent } from '@/types/acp'

/** Seed the global adapter cache with a fake connection for `agentId` and hand
 *  back a disconnect spy so a test can assert the DAL disposed it. */
const seedCachedAdapter = async (agentId: string) => {
  let disconnects = 0
  const adapter: AgentAdapter = {
    agent: { id: agentId } as Agent,
    capabilities: null,
    fetch: async () => new Response('ok'),
    ensureSession: async () => {},
    disconnect: () => {
      disconnects++
    },
  }
  await getOrConnectAdapter(
    { id: agentId } as Agent,
    { httpClient: {} as HttpClient, getProxyFetch: () => null as never },
    {
      connectToAgent: (async () => adapter) as never,
    },
  )
  return { disconnectCount: () => disconnects }
}

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

beforeEach(async () => {
  await resetTestDatabase()
  clearAdapterCache()
})

/** Build a stub HttpClient where `get` resolves to a JSON payload or throws.
 *  Real HttpClient eagerly fires the request, so the base promise rejects
 *  even when callers only consume `.json()`. To match that, we attach a no-op
 *  `.catch` to the base so rejections don't surface as unhandled. */
const makeHttpClient = (impl: () => unknown): HttpClient => {
  const invoke = <T>(): Promise<T> => Promise.resolve().then(() => impl() as Promise<T>)
  const get = (): ResponsePromise => {
    const base = invoke<unknown>().then((data) => new Response(JSON.stringify(data))) as ResponsePromise
    base.catch(() => {})
    base.json = <T>(): Promise<T> => invoke<T>()
    base.text = () => invoke<unknown>().then((d) => JSON.stringify(d))
    return base
  }
  return {
    get,
    head: get,
    post: get,
    put: get,
    patch: get,
    delete: get,
  }
}

const httpErrorOf = (status: number): HttpError => new HttpError(new Response(null, { status }))

describe('agents DAL', () => {
  describe('createAgent', () => {
    it('persists an agent locally before the user connects a cloud account', async () => {
      const db = getDb()
      await createAgent(db, {
        id: 'local-agent',
        name: 'Local agent',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://example.test/ws',
        userId: null,
      })

      const row = await db.select().from(agentsTable).get()
      expect(row).toMatchObject({ id: 'local-agent', userId: null })
    })

    it('inserts a custom agent with the caller-supplied userId', async () => {
      const db = getDb()
      await createAgent(db, {
        id: 'agent-1',
        name: 'Custom Remote',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://example.test/ws',
        userId: 'user-42',
      })

      const row = await db.select().from(agentsTable).get()
      expect(row?.id).toBe('agent-1')
      expect(row?.userId).toBe('user-42')
      expect(row?.type).toBe('remote-acp')
      expect(row?.transport).toBe('websocket')
      expect(row?.enabled).toBe(1)
      expect(row?.deletedAt).toBeNull()
    })

    it('persists a custom agent on the iroh transport (NodeId/ticket in url)', async () => {
      const db = getDb()
      const nodeId = 'a'.repeat(52)
      await createAgent(db, {
        id: 'agent-iroh',
        name: 'Laptop Bridge',
        type: 'remote-acp',
        transport: 'iroh',
        url: nodeId,
        userId: 'user-42',
      })

      const row = await db.select().from(agentsTable).get()
      expect(row?.transport).toBe('iroh')
      expect(row?.url).toBe(nodeId)
    })

    it('defaults enabled = 1 when omitted', async () => {
      await createAgent(getDb(), {
        id: 'agent-default',
        name: 'Defaults',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://example.test/acp',
        userId: 'u1',
      })
      const row = await getDb().select().from(agentsTable).get()
      expect(row?.enabled).toBe(1)
    })
  })

  describe('updateAgent', () => {
    it('patches a custom agent in place', async () => {
      await createAgent(getDb(), {
        id: 'a1',
        name: 'Original',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://old/ws',
        userId: 'u1',
      })

      await updateAgent(getDb(), 'a1', { name: 'Renamed', enabled: 0 })

      const row = await getDb().select().from(agentsTable).get()
      expect(row?.name).toBe('Renamed')
      expect(row?.enabled).toBe(0)
    })

    it('refuses to edit the built-in agent', async () => {
      await expect(updateAgent(getDb(), builtInAgent.id, { name: 'nope' })).rejects.toThrow(/built-in/)
    })

    it('no-ops on an empty patch (does not touch DB)', async () => {
      await createAgent(getDb(), {
        id: 'a2',
        name: 'Untouched',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://x',
        userId: 'u1',
      })
      await updateAgent(getDb(), 'a2', {})
      const row = await getDb().select().from(agentsTable).get()
      expect(row?.name).toBe('Untouched')
    })

    it('disposes the warm ACP connection when the wire identity (url) changes', async () => {
      await createAgent(getDb(), {
        id: 'a-url',
        name: 'Wired',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://old/ws',
        userId: 'u1',
      })
      const cached = await seedCachedAdapter('a-url')

      await updateAgent(getDb(), 'a-url', { url: 'wss://new/ws' })

      expect(cached.disconnectCount()).toBe(1)
    })

    it('clears ACP sessions from every thread using an agent whose wire identity changes', async () => {
      await createAgent(getDb(), {
        id: 'a-sessions',
        name: 'Wired',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://old/ws',
        userId: 'u1',
      })
      await getDb()
        .insert(chatThreadsTable)
        .values([
          { id: 'thread-a1', agentId: 'a-sessions', acpSessionId: 'session-a1' },
          { id: 'thread-a2', agentId: 'a-sessions', acpSessionId: 'session-a2' },
          { id: 'thread-other', agentId: 'other-agent', acpSessionId: 'session-other' },
        ])

      await updateAgent(getDb(), 'a-sessions', { url: 'wss://new/ws' })

      expect((await getChatThread(getDb(), 'thread-a1'))?.acpSessionId).toBeNull()
      expect((await getChatThread(getDb(), 'thread-a2'))?.acpSessionId).toBeNull()
      expect((await getChatThread(getDb(), 'thread-other'))?.acpSessionId).toBe('session-other')
    })

    it('preserves the connection and ACP sessions when submitted wire fields are unchanged', async () => {
      await createAgent(getDb(), {
        id: 'a-name',
        name: 'Before',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://keep/ws',
        userId: 'u1',
      })
      const cached = await seedCachedAdapter('a-name')
      await getDb()
        .insert(chatThreadsTable)
        .values({ id: 'thread-same-wire', agentId: 'a-name', acpSessionId: 'session-same-wire' })

      await updateAgent(getDb(), 'a-name', {
        name: 'After',
        transport: 'websocket',
        url: 'wss://keep/ws',
      })

      expect(cached.disconnectCount()).toBe(0)
      expect((await getChatThread(getDb(), 'thread-same-wire'))?.acpSessionId).toBe('session-same-wire')
    })

    it('disposes the warm ACP connection when the agent is disabled', async () => {
      await createAgent(getDb(), {
        id: 'a-off',
        name: 'Switched off',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://x',
        userId: 'u1',
      })
      const cached = await seedCachedAdapter('a-off')

      await updateAgent(getDb(), 'a-off', { enabled: 0 })

      expect(cached.disconnectCount()).toBe(1)
    })

    it('keeps the warm ACP connection when the agent is re-enabled', async () => {
      await createAgent(getDb(), {
        id: 'a-on',
        name: 'Switched on',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://x',
        enabled: 0,
        userId: 'u1',
      })
      const cached = await seedCachedAdapter('a-on')

      await updateAgent(getDb(), 'a-on', { enabled: 1 })

      expect(cached.disconnectCount()).toBe(0)
    })
  })

  describe('isAgentActive', () => {
    const custom = {
      name: 'Custom',
      type: 'remote-acp',
      transport: 'websocket',
      url: 'wss://x',
      userId: 'u1',
    } as const

    it('accepts an enabled custom agent and refuses a disabled, deleted, or unknown one', async () => {
      await createAgent(getDb(), { ...custom, id: 'on' })
      await createAgent(getDb(), { ...custom, id: 'off', enabled: 0 })
      await createAgent(getDb(), { ...custom, id: 'gone' })
      await deleteAgent(getDb(), 'gone')
      const asAgent = (id: string) => ({ ...custom, id, isSystem: 0 }) as Agent

      expect(await isAgentActive(getDb(), asAgent('on'))).toBe(true)
      expect(await isAgentActive(getDb(), asAgent('off'))).toBe(false)
      expect(await isAgentActive(getDb(), asAgent('gone'))).toBe(false)
      expect(await isAgentActive(getDb(), asAgent('never-existed'))).toBe(false)
    })

    it('trusts the row, not the enabled flag on the object the chat kept', async () => {
      await createAgent(getDb(), { ...custom, id: 'stale', enabled: 0 })

      expect(await isAgentActive(getDb(), { ...custom, id: 'stale', isSystem: 0, enabled: 1 } as Agent)).toBe(false)
    })

    it('accepts a system agent only while discovery still lists it', async () => {
      const systemAgent = { id: 'sys', type: 'managed-acp', isSystem: 1 } as Agent
      await getDb().insert(agentsSystemTable).values({
        id: 'sys',
        name: 'Sys',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://sys',
        fetchedAt: nowIso(),
      })
      expect(await isAgentActive(getDb(), systemAgent)).toBe(true)

      await getDb().delete(agentsSystemTable).where(eq(agentsSystemTable.id, 'sys'))
      expect(await isAgentActive(getDb(), systemAgent)).toBe(false)
    })

    it('always accepts the built-in agent, which has no row', async () => {
      expect(await isAgentActive(getDb(), builtInAgent)).toBe(true)
    })

    it('accepts an org agent only while the org still gives it to the member', async () => {
      const orgAgent = {
        id: 'org-1',
        type: 'managed-acp',
        isSystem: 1,
        orgCategory: 'sealed',
        orgOrigin: 'admin',
      } as Agent
      await getDb().insert(orgAgentsTable).values({
        id: 'org-1',
        name: 'Org',
        url: 'wss://app.test/v1/org/agents/ws?agent=org-1',
        category: 'sealed',
        type: 'managed-acp',
        origin: 'admin',
      })
      expect(await isAgentActive(getDb(), orgAgent)).toBe(true)

      await getDb().delete(orgAgentsTable).where(eq(orgAgentsTable.id, 'org-1'))
      expect(await isAgentActive(getDb(), orgAgent)).toBe(false)
    })

    describe('an admin agent row stored before admin agents moved to the backend route', () => {
      const legacyRow = (id: string, origin: 'admin' | 'deployment' | null) => ({
        id,
        name: 'Legacy',
        url: 'wss://agent.example.test/acp',
        category: 'sealed' as const,
        type: 'remote-acp' as const,
        origin,
      })
      const asOrgAgent = (row: ReturnType<typeof legacyRow>) =>
        orgRowToAgent({ ...row, description: null, icon: null, capabilities: null })

      it.each([
        ['an admin row', 'admin' as const],
        ['a row stored before origin existed', null],
      ])('is unavailable when it is %s still stored as remote-acp', async (_, origin) => {
        const row = legacyRow('legacy-org', origin)
        await getDb().insert(orgAgentsTable).values(row)
        expect(await isAgentActive(getDb(), asOrgAgent(row))).toBe(false)
      })

      it('leaves a deployment agent with a URL of its own available', async () => {
        const row = legacyRow('deployment-remote', 'deployment')
        await getDb().insert(orgAgentsTable).values(row)
        expect(await isAgentActive(getDb(), asOrgAgent(row))).toBe(true)
      })

      it('is never dialed, by the warm-up or a send, which both connect through the adapter cache', async () => {
        const row = legacyRow('legacy-dial', 'admin')
        await getDb().insert(orgAgentsTable).values(row)
        const openTransport = mock(async () => {
          throw new Error('dialed a legacy admin agent')
        })
        await expect(
          getOrConnectAdapter(
            asOrgAgent(row),
            { httpClient: {} as HttpClient, getProxyFetch: () => null as never },
            { openTransport },
          ),
        ).rejects.toThrow('"kind":"agent-unavailable"')
        expect(openTransport).not.toHaveBeenCalled()
      })
    })

    it.each([
      ['disabled', (id: string) => updateAgent(getDb(), id, { enabled: 0 })],
      ['deleted', (id: string) => deleteAgent(getDb(), id)],
    ])('stops the adapter cache from dialing an agent once it is %s', async (_, deactivate) => {
      await createAgent(getDb(), { ...custom, id: 'inactive' })
      const agent = { ...custom, id: 'inactive', isSystem: 0, enabled: 1, deletedAt: null } as Agent
      await seedCachedAdapter('inactive')
      await deactivate('inactive')

      const openTransport = mock(async () => {
        throw new Error('dialed an inactive agent')
      })
      await expect(
        getOrConnectAdapter(
          agent,
          { httpClient: {} as HttpClient, getProxyFetch: () => null as never },
          { openTransport },
        ),
      ).rejects.toThrow('"kind":"agent-unavailable"')
      expect(openTransport).not.toHaveBeenCalled()
    })
  })

  describe('deleteAgent', () => {
    it('soft-deletes by stamping deletedAt; does not hard-delete', async () => {
      await createAgent(getDb(), {
        id: 'a-del',
        name: 'Doomed',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://x',
        userId: 'u1',
      })

      await deleteAgent(getDb(), 'a-del')

      const row = await getDb().select().from(agentsTable).get()
      expect(row).toBeDefined()
      expect(row?.deletedAt).not.toBeNull()
    })

    it('refuses to delete the built-in agent', async () => {
      await expect(deleteAgent(getDb(), builtInAgent.id)).rejects.toThrow(/built-in/)
    })

    it('disposes the agent warm ACP connection on delete', async () => {
      await createAgent(getDb(), {
        id: 'a-disp',
        name: 'Doomed',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://x',
        userId: 'u1',
      })
      const cached = await seedCachedAdapter('a-disp')

      await deleteAgent(getDb(), 'a-disp')

      expect(cached.disconnectCount()).toBe(1)
    })
  })

  describe('loadAllAgents', () => {
    const seedSystemAndCustomRows = async () => {
      await getDb().insert(agentsSystemTable).values({
        id: 'hosted-agent',
        name: 'Assistant',
        type: 'managed-http',
        transport: 'http',
        url: '/v1/agent/chat',
        fetchedAt: new Date().toISOString(),
      })
      await createAgent(getDb(), {
        id: 'custom-agent',
        name: 'Custom',
        type: 'remote-acp',
        transport: 'websocket',
        url: 'wss://custom.example/ws',
        userId: 'u1',
      })
    }

    it('loads the built-in agent, then system rows, then org rows, then custom rows', async () => {
      await seedSystemAndCustomRows()
      await getDb().insert(orgAgentsTable).values({
        id: 'org-agent',
        name: 'Org',
        url: 'wss://org.test',
        category: 'extensible',
        type: 'remote-acp',
      })

      const agents = await loadAllAgents(getDb())

      expect(agents.map((agent) => agent.id)).toEqual([builtInAgent.id, 'hosted-agent', 'org-agent', 'custom-agent'])
      expect(agents[2]).toMatchObject({ isSystem: 1, orgCategory: 'extensible', transport: 'websocket' })
    })

    it('leaves the built-in agent out when the deployment disables it', async () => {
      await seedSystemAndCustomRows()

      const agents = await loadAllAgents(getDb(), { includeBuiltIn: false })

      expect(agents.map((agent) => agent.id)).toEqual(['hosted-agent', 'custom-agent'])
    })

    it('clamps a custom row whose plaintext type was rewritten to managed-http', async () => {
      await seedSystemAndCustomRows()
      // What a server could write into the synced, unencrypted `type` column.
      const rewrittenType = 'managed-http' as CustomAgentType
      await getDb().update(agentsTable).set({ type: rewrittenType }).where(eq(agentsTable.id, 'custom-agent'))

      const agents = await loadAllAgents(getDb())

      expect(agents.find((agent) => agent.id === 'custom-agent')?.type).toBe('remote-acp')
    })
  })

  describe('composeAllAgents', () => {
    const customAgent = (id: string, name: string): Agent => ({
      id,
      name,
      type: 'remote-acp',
      transport: 'websocket',
      url: `wss://${id}`,
      description: null,
      icon: null,
      isSystem: 0,
      enabled: 1,
      deletedAt: null,
      userId: 'u1',
    })
    const systemAgent = (id: string, name: string): Agent => ({
      id,
      name,
      type: 'managed-acp',
      transport: 'websocket',
      url: `wss://${id}`,
      description: null,
      icon: null,
      isSystem: 1,
      enabled: 1,
      deletedAt: null,
      userId: null,
    })

    it('returns built-in first, then system, then customs', () => {
      const result = composeAllAgents(
        [systemAgent('sys-a', 'Alpha System'), systemAgent('sys-z', 'Zulu System')],
        [customAgent('c-a', 'Alpha Custom'), customAgent('c-z', 'Zulu Custom')],
      )

      expect(result.map((a) => a.id)).toEqual([builtInAgent.id, 'sys-a', 'sys-z', 'c-a', 'c-z'])
    })

    it('returns just built-in when no system or customs', () => {
      const result = composeAllAgents([], [])
      expect(result).toEqual([builtInAgent])
    })

    it('includes built-in when includeBuiltIn is true', () => {
      const result = composeAllAgents([systemAgent('sys-a', 'Alpha System')], [], { includeBuiltIn: true })
      expect(result.map((a) => a.id)).toEqual([builtInAgent.id, 'sys-a'])
    })

    it('omits built-in entirely when includeBuiltIn is false', () => {
      const result = composeAllAgents([systemAgent('sys-a', 'Alpha System')], [customAgent('c-a', 'Alpha Custom')], {
        includeBuiltIn: false,
      })
      expect(result.map((a) => a.id)).toEqual(['sys-a', 'c-a'])
    })

    it('returns an empty list when built-in disabled and there are no other agents', () => {
      expect(composeAllAgents([], [], { includeBuiltIn: false })).toEqual([])
    })
  })

  describe('agent secrets', () => {
    it('round-trips apiKey and authMethod via setAgentSecrets/getAgentSecrets', async () => {
      await setAgentSecrets(getDb(), 'agent-x', { apiKey: 'sk-test', authMethod: 'bearer' })

      const round1 = await getAgentSecrets(getDb(), 'agent-x')
      expect(round1).toEqual({ apiKey: 'sk-test', authMethod: 'bearer' })

      // Partial update preserves the other column.
      await setAgentSecrets(getDb(), 'agent-x', { apiKey: 'sk-rotated' })

      const round2 = await getAgentSecrets(getDb(), 'agent-x')
      expect(round2).toEqual({ apiKey: 'sk-rotated', authMethod: 'bearer' })
    })

    it('returns null when no secrets row exists for the agent', async () => {
      const result = await getAgentSecrets(getDb(), 'unknown-agent')
      expect(result).toBeNull()
    })

    it('inserts a fresh row when none exists', async () => {
      await setAgentSecrets(getDb(), 'new-agent', { authMethod: 'oauth' })
      const result = await getAgentSecrets(getDb(), 'new-agent')
      expect(result).toEqual({ apiKey: null, authMethod: 'oauth' })
    })
  })

  describe('refreshSystemAgents', () => {
    const baseResponse: AgentDiscoveryResponse = {
      version: '1',
      agents: [
        {
          id: 'haystack-rag',
          name: 'RAG Chat',
          type: 'managed-acp',
          transport: 'websocket',
          url: 'wss://thunderbolt.example/v1/haystack/ws?pipeline=rag',
          description: 'Retrieval-augmented chat',
          icon: null,
          isSystem: 1,
        },
      ],
      allowCustomAgents: true,
    }

    it('upserts returned agents and stamps fetchedAt on 200', async () => {
      const client = makeHttpClient(async () => baseResponse)

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: true, wireIdentityChangedAgents: [], defaultAgent: null })

      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.id).toBe('haystack-rag')
      expect(rows[0]?.name).toBe('RAG Chat')
      expect(rows[0]?.fetchedAt).toBeTruthy()
    })

    it('invalidates only system-agent sessions whose discovered wire identity changed', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb()
        .insert(agentsSystemTable)
        .values([
          {
            id: 'changed-agent',
            name: 'Changed',
            type: 'managed-acp',
            transport: 'websocket',
            url: 'wss://old.example/ws',
            fetchedAt,
          },
          {
            id: 'unchanged-agent',
            name: 'Unchanged',
            type: 'managed-acp',
            transport: 'websocket',
            url: 'wss://stable.example/ws',
            fetchedAt,
          },
        ])
      await getDb()
        .insert(chatThreadsTable)
        .values([
          { id: 'thread-changed-system', agentId: 'changed-agent', acpSessionId: 'session-changed' },
          { id: 'thread-unchanged-system', agentId: 'unchanged-agent', acpSessionId: 'session-unchanged' },
        ])
      const changedAdapter = await seedCachedAdapter('changed-agent')
      const unchangedAdapter = await seedCachedAdapter('unchanged-agent')
      const response: AgentDiscoveryResponse = {
        version: '1',
        agents: [
          {
            id: 'changed-agent',
            name: 'Changed',
            type: 'managed-acp',
            transport: 'websocket',
            url: 'wss://new.example/ws',
            description: null,
            icon: null,
            isSystem: 1,
          },
          {
            id: 'unchanged-agent',
            name: 'Unchanged',
            type: 'managed-acp',
            transport: 'websocket',
            url: 'wss://stable.example/ws',
            description: null,
            icon: null,
            isSystem: 1,
          },
        ],
        allowCustomAgents: true,
      }

      const result = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => response),
      )

      expect(result).toEqual({
        refreshed: true,
        wireIdentityChangedAgents: [
          {
            id: 'changed-agent',
            name: 'Changed',
            type: 'managed-acp',
            transport: 'websocket',
            url: 'wss://new.example/ws',
            description: null,
            icon: null,
            isSystem: 1,
            enabled: 1,
            deletedAt: null,
            userId: null,
          },
        ],
        defaultAgent: null,
      })
      expect((await getChatThread(getDb(), 'thread-changed-system'))?.acpSessionId).toBeNull()
      expect((await getChatThread(getDb(), 'thread-unchanged-system'))?.acpSessionId).toBe('session-unchanged')
      expect(changedAdapter.disconnectCount()).toBe(1)
      expect(unchangedAdapter.disconnectCount()).toBe(0)

      const unchangedResult = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => response),
      )
      expect(unchangedResult).toEqual({ refreshed: true, wireIdentityChangedAgents: [], defaultAgent: null })
    })

    it('removes local rows that disappear from the discovery response', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb().insert(agentsSystemTable).values({
        id: 'legacy',
        name: 'Legacy',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://legacy',
        description: null,
        icon: null,
        fetchedAt,
      })

      const client = makeHttpClient(async () => baseResponse)
      await refreshSystemAgents(getDb(), client)

      const ids = (await getDb().select().from(agentsSystemTable).all()).map((r) => r.id)
      expect(ids).toEqual(['haystack-rag'])
    })

    it('skips a kind this build does not know, so a newer backend cannot add one', async () => {
      const futureDescriptor = { ...baseResponse.agents[0]!, id: 'future', type: 'future-kind' }
      const response = {
        ...baseResponse,
        agents: [...baseResponse.agents, futureDescriptor],
        defaultAgentId: 'future',
      } as unknown as AgentDiscoveryResponse

      const result = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => response),
      )

      expect(result).toMatchObject({ refreshed: true, defaultAgent: null })
      const ids = (await getDb().select().from(agentsSystemTable).all()).map((row) => row.id)
      expect(ids).toEqual(['haystack-rag'])
    })

    it('skips remote-acp entries in the response (system table is managed-acp only)', async () => {
      const response: AgentDiscoveryResponse = {
        version: '1',
        agents: [
          {
            id: 'remote-only',
            name: 'Remote',
            type: 'remote-acp',
            transport: 'websocket',
            url: 'wss://x',
            description: null,
            icon: null,
            isSystem: 0,
          },
        ],
        allowCustomAgents: true,
      }
      const client = makeHttpClient(async () => response)

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: true, wireIdentityChangedAgents: [], defaultAgent: null })
      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toEqual([])
    })

    const hostedAgentResponse: AgentDiscoveryResponse = {
      version: '1',
      agents: [
        ...baseResponse.agents,
        {
          id: 'hosted-agent',
          name: 'Assistant',
          type: 'managed-http',
          transport: 'http',
          url: '/v1/agent/chat',
          description: null,
          icon: null,
          isSystem: 1,
          anonymousSafe: true,
        },
      ],
      allowCustomAgents: true,
      defaultAgentId: 'hosted-agent',
    }

    it('seeds managed-http agents and flags the discovered default', async () => {
      const result = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => hostedAgentResponse),
      )

      expect(result).toMatchObject({
        refreshed: true,
        defaultAgent: { id: 'hosted-agent', type: 'managed-http', transport: 'http', url: '/v1/agent/chat' },
      })
      const rows = await getDb().select().from(agentsSystemTable).orderBy(agentsSystemTable.id).all()
      expect(rows.map(({ id, type, isDefault }) => ({ id, type, isDefault }))).toEqual([
        { id: 'haystack-rag', type: 'managed-acp', isDefault: 0 },
        { id: 'hosted-agent', type: 'managed-http', isDefault: 1 },
      ])
    })

    it('clears the default flag when the response stops naming a default', async () => {
      await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => hostedAgentResponse),
      )

      const { defaultAgentId: _, ...withoutDefault } = hostedAgentResponse
      const result = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => withoutDefault),
      )

      expect(result).toMatchObject({ refreshed: true, defaultAgent: null })
      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows.every((row) => row.isDefault === 0)).toBe(true)
    })

    it('lets a newer refresh win when an aborted older one resolves after it', async () => {
      // An anonymous refresh is still in flight when the visitor signs in.
      const resolvers: { anonymous?: () => void } = {}
      const anonymousClient = makeHttpClient(
        () =>
          new Promise((_, reject) => {
            resolvers.anonymous = () => reject(httpErrorOf(403))
          }),
      )
      const anonymous = new AbortController()
      const anonymousRefresh = refreshSystemAgents(getDb(), anonymousClient, anonymous.signal)
      await Promise.resolve()

      anonymous.abort()
      const signedIn = await refreshSystemAgents(
        getDb(),
        makeHttpClient(async () => hostedAgentResponse),
      )
      resolvers.anonymous!()

      expect(signedIn).toMatchObject({ refreshed: true })
      expect(await anonymousRefresh).toEqual({ refreshed: false, reason: 'aborted' })
      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows.map((row) => row.id).sort()).toEqual(['haystack-rag', 'hosted-agent'])
    })

    it('clears agents_system on 403 (anonymous user)', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb().insert(agentsSystemTable).values({
        id: 'stale',
        name: 'Stale',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://stale',
        description: null,
        icon: null,
        fetchedAt,
      })

      const client = makeHttpClient(async () => {
        throw httpErrorOf(403)
      })

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: false, reason: 'unauthenticated' })

      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toEqual([])
    })

    it('clears agents_system on 401 (unauthenticated)', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb().insert(agentsSystemTable).values({
        id: 'stale',
        name: 'Stale',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://stale',
        description: null,
        icon: null,
        fetchedAt,
      })

      const client = makeHttpClient(async () => {
        throw httpErrorOf(401)
      })

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: false, reason: 'unauthenticated' })
      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toEqual([])
    })

    it('logs a discovery failure other than 401/403, and stays quiet about an aborted one', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const failure = new TypeError('Network down')
      const failing = makeHttpClient(async () => {
        throw failure
      })

      try {
        await refreshSystemAgents(getDb(), failing)
        expect(warn).toHaveBeenCalledWith('Agent discovery failed; keeping the cached agents', failure)

        warn.mockClear()
        const aborted = new AbortController()
        aborted.abort()
        await refreshSystemAgents(getDb(), failing, aborted.signal)
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('preserves existing rows on network error', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb().insert(agentsSystemTable).values({
        id: 'cached',
        name: 'Cached',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://cached',
        description: null,
        icon: null,
        fetchedAt,
      })

      const client = makeHttpClient(async () => {
        throw new TypeError('Network down')
      })

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: false, reason: 'network' })

      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.id).toBe('cached')
    })

    it('preserves existing rows on 5xx', async () => {
      const fetchedAt = new Date().toISOString()
      await getDb().insert(agentsSystemTable).values({
        id: 'cached',
        name: 'Cached',
        type: 'managed-acp',
        transport: 'websocket',
        url: 'wss://cached',
        description: null,
        icon: null,
        fetchedAt,
      })

      const client = makeHttpClient(async () => {
        throw httpErrorOf(503)
      })

      const result = await refreshSystemAgents(getDb(), client)
      expect(result).toEqual({ refreshed: false, reason: 'network' })

      const rows = await getDb().select().from(agentsSystemTable).all()
      expect(rows).toHaveLength(1)
    })
  })
})
