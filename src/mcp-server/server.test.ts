/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { callTool, rpc, seedWorld, testDeps } from './test-helpers'

const expectedTools = [
  'search',
  'list_chats',
  'get_chat',
  'list_messages',
  'get_message',
  'list_projects',
  'get_project',
  'list_tasks',
  'list_skills',
  'get_skill',
  'list_automations',
  'get_automation',
  'list_agents',
  'get_memory',
].sort()

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(async () => {
  await resetTestDatabase()
  await seedWorld()
})

describe('protocol', () => {
  it('initializes', async () => {
    const { result } = await rpc(testDeps(), 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(result).toMatchObject({ serverInfo: { name: 'thunderbolt' }, capabilities: { tools: {} } })
  })

  it('lists exactly the 14 tools, all read-only', async () => {
    const { result } = await rpc(testDeps(), 'tools/list')
    const tools = result?.tools ?? []
    expect(tools.map((tool) => tool.name).sort()).toEqual(expectedTools)
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
  })

  it('serves two requests in a row', async () => {
    expect((await callTool(testDeps(), 'list_projects')).isError).toBe(false)
    expect((await callTool(testDeps(), 'list_projects')).isError).toBe(false)
  })
})

describe('access', () => {
  it.each([
    ['signed_out', 'Thunderbolt is signed out on this device. Sign in to Thunderbolt and try again.'],
    [
      'locked',
      "Thunderbolt's encrypted data is locked on this device. Finish setting up sync in Thunderbolt and try again.",
    ],
  ] as const)('%s returns an error on every tool but still lists tools', async (access, message) => {
    const deps = testDeps(access)
    expect((await rpc(deps, 'tools/list')).result?.tools).toHaveLength(14)
    const args: Record<string, Record<string, unknown>> = {
      search: { query: 'x' },
      get_chat: { id: 'x' },
      list_messages: { chatId: 'x' },
      get_message: { id: 'x' },
      get_project: { id: 'x' },
      get_skill: { name: 'x' },
      get_automation: { id: 'x' },
    }
    for (const name of expectedTools) {
      expect(await callTool(deps, name, args[name])).toMatchObject({ isError: true, text: message })
    }
  })
})
