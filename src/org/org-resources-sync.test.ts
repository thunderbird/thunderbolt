/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import * as adapterCache from '@/acp/adapter-cache'
import {
  chatThreadsTable,
  orgAgentsTable,
  orgDisabledCatalogModelsTable,
  orgMcpServersTable,
  orgModelsTable,
  orgPoliciesTable,
  orgSkillsTable,
} from '@/db/tables'
import { createClient } from '@/lib/http'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { clearOrgResources, fetchAndStoreOrgResources } from './org-resources-sync'

const reply: OrgResourcesResponse = {
  policies: { ...orgPolicyDefaults, personal_models_allowed: false },
  disabledCatalogModels: ['opus-5-5'],
  models: [
    {
      id: 'model-1',
      name: 'Team GPT',
      provider: 'openrouter',
      vendor: 'openai',
      description: null,
      wire: 'openai',
      toolUsage: true,
      isConfidential: false,
      startWithReasoning: false,
      reasoningEffort: null,
      supportsParallelToolCalls: true,
      contextWindow: 128_000,
      imageSupport: 'supported',
    },
  ],
  mcpServers: [{ id: 'mcp-1', name: 'Docs', type: 'http', url: 'https://mcp.test/mcp', viaProxy: true }],
  skills: [{ id: 'skill-1', name: 'summarize', label: 'Summarize', description: null, instruction: 'Summarize.' }],
  agents: [
    {
      id: 'agent-1',
      name: 'Coder',
      description: null,
      icon: null,
      url: 'wss://agent.test',
      category: 'sealed',
      capabilities: null,
      type: 'remote-acp',
      origin: 'admin',
    },
  ],
}

const tables = [
  orgPoliciesTable,
  orgDisabledCatalogModelsTable,
  orgModelsTable,
  orgMcpServersTable,
  orgSkillsTable,
  orgAgentsTable,
]

const rowCounts = async () => Promise.all(tables.map(async (table) => (await getDb().select().from(table)).length))

/** A client whose `org/resources` answers with `respond`. */
const clientAnswering = (respond: () => Promise<Response>) =>
  createClient({ prefixUrl: 'http://backend.test/v1', fetch: () => respond() })

const json =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status })

describe('fetchAndStoreOrgResources', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const store = (respond: () => Promise<Response>, signal = new AbortController().signal) =>
    fetchAndStoreOrgResources(getDb(), clientAnswering(respond), signal)

  it('writes every table from the reply', async () => {
    expect((await store(json(reply))).status).toBe('stored')

    const db = getDb()
    expect(await db.select().from(orgPoliciesTable)).toEqual([
      { id: 'personal_models_allowed', value: 'false' },
      { id: 'personal_agents_allowed', value: 'true' },
      { id: 'builtin_agent_allowed', value: 'true' },
    ])
    expect(await db.select().from(orgDisabledCatalogModelsTable)).toEqual([{ id: 'opus-5-5' }])
    expect(await db.select().from(orgModelsTable)).toEqual([
      {
        id: 'org:model-1',
        name: 'Team GPT',
        provider: 'openrouter',
        vendor: 'openai',
        description: null,
        wire: 'openai',
        toolUsage: 1,
        isConfidential: 0,
        startWithReasoning: 0,
        reasoningEffort: null,
        supportsParallelToolCalls: 1,
        contextWindow: 128_000,
        imageSupport: 'supported',
      },
    ])
    expect(await db.select().from(orgMcpServersTable)).toEqual([
      { id: 'mcp-1', name: 'Docs', type: 'http', url: 'https://mcp.test/mcp', viaProxy: 1 },
    ])
    expect(await db.select().from(orgSkillsTable)).toEqual(reply.skills)
    expect(await db.select().from(orgAgentsTable)).toEqual(reply.agents)
  })

  it("stores no provider for a model from a backend that doesn't send one", async () => {
    const { provider: _, ...olderModel } = reply.models[0]
    expect((await store(json({ ...reply, models: [olderModel] }))).status).toBe('stored')
    expect(await getDb().select({ provider: orgModelsTable.provider }).from(orgModelsTable)).toEqual([
      { provider: null },
    ])
  })

  it('stores no provider for a model whose provider this build does not know', async () => {
    const newerModel = { ...reply.models[0], provider: 'newprovider' } as unknown as OrgResourcesResponse['models'][0]
    expect((await store(json({ ...reply, models: [newerModel] }))).status).toBe('stored')
    expect(await getDb().select({ provider: orgModelsTable.provider }).from(orgModelsTable)).toEqual([
      { provider: null },
    ])
  })

  it("stores no origin for an agent from a backend that doesn't send one", async () => {
    const { origin: _, ...olderAgent } = reply.agents[0]
    expect((await store(json({ ...reply, agents: [olderAgent] }))).status).toBe('stored')
    expect(await getDb().select({ origin: orgAgentsTable.origin }).from(orgAgentsTable)).toEqual([{ origin: null }])
  })

  it('replaces the rows a previous reply wrote', async () => {
    await store(json(reply))
    const empty: OrgResourcesResponse = {
      policies: orgPolicyDefaults,
      disabledCatalogModels: [],
      models: [],
      mcpServers: [],
      skills: [],
      agents: [{ ...reply.agents[0], id: 'agent-2', name: 'Writer' }],
    }
    expect((await store(json(empty))).status).toBe('stored')
    expect(await rowCounts()).toEqual([3, 0, 0, 0, 0, 1])
    expect((await getDb().select().from(orgAgentsTable)).map((agent) => agent.id)).toEqual(['agent-2'])
  })

  it('empties every table on a 401', async () => {
    await store(json(reply))
    expect((await store(json({ code: 'UNAUTHENTICATED' }, 401))).status).toBe('cleared')
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('keeps the rows on a network error or a server error', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await store(json(reply))
      expect((await store(() => Promise.reject(new TypeError('Failed to fetch')))).status).toBe('kept')
      expect((await store(json({}, 503))).status).toBe('kept')
      expect(await rowCounts()).toEqual([3, 1, 1, 1, 1, 1])
    } finally {
      warn.mockRestore()
    }
  })

  it('writes nothing when the refresh was aborted before its reply landed', async () => {
    const controller = new AbortController()
    const late = Promise.withResolvers<Response>()
    const storing = store(() => late.promise, controller.signal)
    controller.abort()
    late.resolve(new Response(JSON.stringify(reply), { status: 200 }))
    expect((await storing).status).toBe('aborted')
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
  })
})

describe('org agent wire identity', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })

  const store = (body: OrgResourcesResponse) =>
    fetchAndStoreOrgResources(getDb(), clientAnswering(json(body)), new AbortController().signal)

  const seedThread = (id: string, agentId: string) =>
    getDb()
      .insert(chatThreadsTable)
      .values({ id, title: 't', agentId, acpSessionId: `session-${id}` })

  const sessionOf = async (id: string) =>
    (await getDb().select().from(chatThreadsTable).where(eq(chatThreadsTable.id, id)).get())?.acpSessionId

  const agentBase = reply.agents[0]
  const twoAgents = {
    ...reply,
    agents: [agentBase, { ...agentBase, id: 'agent-2', name: 'Writer', url: 'wss://writer.test' }],
  }

  it('resets an agent still listed whose URL or category changed, and leaves one that went away', async () => {
    const dispose = spyOn(adapterCache, 'disposeAdapter')
    try {
      await store({
        ...twoAgents,
        agents: [...twoAgents.agents, { ...agentBase, id: 'agent-3', name: 'Gone', url: 'wss://gone.test' }],
      })
      await seedThread('t1', 'agent-1')
      await seedThread('t2', 'agent-2')
      await seedThread('t3', 'agent-3')
      dispose.mockClear()

      const result = await store({
        ...twoAgents,
        agents: [
          { ...agentBase, url: 'wss://agent.test/moved' },
          { ...twoAgents.agents[1], category: 'extensible' },
        ],
      })
      expect(result.wireIdentityChangedAgents.map((agent) => [agent.id, agent.url, agent.orgCategory])).toEqual([
        ['agent-1', 'wss://agent.test/moved', 'sealed'],
        ['agent-2', 'wss://writer.test', 'extensible'],
      ])
      // agent-3 is no longer listed: its row is gone, which refuses a connect, but its sessions stay.
      expect([await sessionOf('t1'), await sessionOf('t2'), await sessionOf('t3')]).toEqual([null, null, 'session-t3'])
      expect(dispose.mock.calls.map(([id]) => id).sort()).toEqual(['agent-1', 'agent-2'])
    } finally {
      dispose.mockRestore()
    }
  })

  it('resets an admin agent whose route URL changed, as the backend does when the admin moves it', async () => {
    const routed = (rev: string) => ({
      ...agentBase,
      type: 'managed-acp' as const,
      url: `wss://app.test/v1/org/agents/ws?agent=agent-1&rev=${rev}`,
    })
    const dispose = spyOn(adapterCache, 'disposeAdapter')
    try {
      await store({ ...reply, agents: [routed('first')] })
      await seedThread('t1', 'agent-1')
      dispose.mockClear()
      const result = await store({ ...reply, agents: [routed('moved')] })
      expect(result.wireIdentityChangedAgents.map((agent) => agent.id)).toEqual(['agent-1'])
      expect(await sessionOf('t1')).toBeNull()
      expect(dispose.mock.calls.map(([id]) => id)).toEqual(['agent-1'])
    } finally {
      dispose.mockRestore()
    }
  })

  it('reports nothing when the agents stay as they were', async () => {
    await store(twoAgents)
    await seedThread('t1', 'agent-1')
    const result = await store({
      ...twoAgents,
      agents: twoAgents.agents.map((agent) => ({ ...agent, name: 'Renamed' })),
    })
    expect(result.wireIdentityChangedAgents).toEqual([])
    expect(await sessionOf('t1')).toBe('session-t1')
  })

  it('leaves the synced threads alone on a 401 and on sign-out, disposing the adapters', async () => {
    const dispose = spyOn(adapterCache, 'disposeAdapter')
    await store(twoAgents)
    await seedThread('t1', 'agent-1')
    dispose.mockClear()
    const result = await fetchAndStoreOrgResources(
      getDb(),
      clientAnswering(json({ code: 'UNAUTHENTICATED' }, 401)),
      new AbortController().signal,
    )
    expect(result).toEqual({ status: 'cleared', wireIdentityChangedAgents: [] })
    expect(await sessionOf('t1')).toBe('session-t1')
    expect(dispose.mock.calls.map(([id]) => id).sort()).toEqual(['agent-1', 'agent-2'])
    dispose.mockRestore()

    await store(twoAgents)
    await clearOrgResources(getDb())
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
    expect(await sessionOf('t1')).toBe('session-t1')
  })
})

describe('clearOrgResources', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('empties every org table', async () => {
    await fetchAndStoreOrgResources(getDb(), clientAnswering(json(reply)), new AbortController().signal)
    await clearOrgResources(getDb())
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
  })
})
