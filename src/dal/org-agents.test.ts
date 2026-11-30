/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgAgentsTable } from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { getAllOrgAgents, getOrgAgentCategory, orgRowToAgent } from './org-agents'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

const row = {
  id: 'org-1',
  name: 'Coder',
  description: 'Writes code',
  icon: null,
  url: 'wss://coder.test/acp',
  category: 'extensible' as const,
  capabilities: null,
  type: 'remote-acp' as const,
}

describe('org agents DAL', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })

  it('lifts a row into a read-only agent that carries its category', () => {
    expect(orgRowToAgent(row)).toEqual({
      id: 'org-1',
      name: 'Coder',
      type: 'remote-acp',
      transport: 'websocket',
      url: 'wss://coder.test/acp',
      description: 'Writes code',
      icon: null,
      isSystem: 1,
      enabled: 1,
      deletedAt: null,
      userId: null,
      orgCategory: 'extensible',
    })
  })

  it('lists the rows by name', async () => {
    await getDb()
      .insert(orgAgentsTable)
      .values([
        { ...row, id: 'org-2', name: 'Writer' },
        { ...row, id: 'org-1', name: 'Analyst' },
      ])
    expect((await getAllOrgAgents(getDb())).map((agent) => agent.name)).toEqual(['Analyst', 'Writer'])
  })

  it("reads an agent's category as stored now, or null once it is gone", async () => {
    await getDb().insert(orgAgentsTable).values(row)
    expect(await getOrgAgentCategory(getDb(), 'org-1')).toBe('extensible')
    expect(await getOrgAgentCategory(getDb(), 'missing')).toBeNull()
  })
})
