/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgAgentsTable } from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import {
  agentTakesMemberSkills,
  getAllOrgAgents,
  getOrgAgentCategory,
  isAdminOrgAgent,
  isDeploymentOrgAgent,
  orgRowToAgent,
} from './org-agents'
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
  origin: 'admin' as const,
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
      orgOrigin: 'admin',
    })
  })

  it('tells a deployment agent from an admin one by origin', () => {
    const agent = (overrides: Partial<typeof orgAgentsTable.$inferSelect>) => orgRowToAgent({ ...row, ...overrides })
    expect(isDeploymentOrgAgent(agent({ origin: 'deployment', type: 'remote-acp' }))).toBe(true)
    expect(isDeploymentOrgAgent(agent({ origin: 'admin', type: 'remote-acp' }))).toBe(false)
  })

  it("reads an admin agent on this backend's route, which is managed-acp, as an admin agent", () => {
    const routed = orgRowToAgent({
      ...row,
      type: 'managed-acp',
      url: 'wss://app.test/v1/org/agents/ws?agent=org-1&rev=abc',
      origin: 'admin',
    })
    expect(isAdminOrgAgent(routed)).toBe(true)
    expect(isDeploymentOrgAgent(routed)).toBe(false)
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

  it('gives a non-org agent the member skills, and an org agent only while it is extensible', async () => {
    const db = getDb()
    await db.insert(orgAgentsTable).values([row, { ...row, id: 'org-2', category: 'sealed' }])
    expect(await agentTakesMemberSkills(db, { id: 'local-1' })).toBe(true)
    expect(await agentTakesMemberSkills(db, orgRowToAgent(row))).toBe(true)
    expect(await agentTakesMemberSkills(db, orgRowToAgent({ ...row, id: 'org-2', category: 'sealed' }))).toBe(false)
    expect(await agentTakesMemberSkills(db, orgRowToAgent({ ...row, id: 'gone' }))).toBe(false)
  })
})
