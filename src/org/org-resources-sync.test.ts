/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import {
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
import { clearOrgResources, fetchAndStoreOrgResources } from './org-resources-sync'

const reply: OrgResourcesResponse = {
  policies: { ...orgPolicyDefaults, personal_models_allowed: false },
  disabledCatalogModels: ['opus-5-5'],
  models: [
    {
      id: 'model-1',
      name: 'Team GPT',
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
    expect(await store(json(reply))).toBe('stored')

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
    expect(await store(json(empty))).toBe('stored')
    expect(await rowCounts()).toEqual([3, 0, 0, 0, 0, 1])
    expect((await getDb().select().from(orgAgentsTable)).map((agent) => agent.id)).toEqual(['agent-2'])
  })

  it('empties every table on a 401', async () => {
    await store(json(reply))
    expect(await store(json({ code: 'UNAUTHENTICATED' }, 401))).toBe('cleared')
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('keeps the rows on a network error or a server error', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await store(json(reply))
      expect(await store(() => Promise.reject(new TypeError('Failed to fetch')))).toBe('kept')
      expect(await store(json({}, 503))).toBe('kept')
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
    expect(await storing).toBe('aborted')
    expect(await rowCounts()).toEqual([0, 0, 0, 0, 0, 0])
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
