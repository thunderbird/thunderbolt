/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import {
  inferencePrices,
  orgAgent,
  orgMembership,
  orgProviderConnection,
  orgResourceGrant,
  scimUser,
  user,
} from '@/db/schema'
import type { AuthAdapter } from '@/identity/access'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { clearSettingsCache } from '@/config/settings'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentAgent, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimMembership } from '@/test-utils/org-groups'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { loadMemberGroups } from './access'
import { listMemberAgents } from './agents'
import { listMemberAgentAccess, listOpenAgentAccess } from './grants'

const orgId = getCurrentOrganizationId()
const request = new Request('https://app.example.test/v1/org/resources')

describe('listMemberAgents', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let adapter: AuthAdapter

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    adapter = (await createAuth(db).$context).adapter
    await db.insert(orgAgent).values({ id: 'custom', orgId, name: 'Coder', url: 'wss://coder.test/acp' })
  })

  afterEach(async () => {
    await cleanup()
  })

  const seedMember = async () => {
    const userId = crypto.randomUUID()
    await db.insert(user).values({ id: userId, name: 'Member', email: `${userId}@example.com` })
    const membership = await addTestMembership(db, userId)
    return { userId, membershipId: membership.id }
  }

  const agentIdsOf = async (userId: string) => {
    const groups = await loadMemberGroups({ adapter, database: db }, userId)
    return groups ? (await listMemberAgents(db, groups, request)).map((agent) => agent.id) : null
  }

  const grantLocal = (localGroupId: string, resourceId = 'custom') =>
    db
      .insert(orgResourceGrant)
      .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId, localGroupId })

  it('carries no price to a member, whatever the agent costs', async () => {
    const granted = await seedMember()
    await seedLocalGroup(db, 'group-a', [granted.membershipId])
    await grantLocal('group-a')
    await db
      .insert(inferencePrices)
      .values({ provider: 'agent', model: 'custom', inputNanoUsdPerToken: 2_500n, outputNanoUsdPerToken: 3_000n })
    const groups = await loadMemberGroups({ adapter, database: db }, granted.userId)
    const [agent] = await listMemberAgents(db, groups!, request)
    expect(agent.id).toBe('custom')
    expect(Object.keys(agent)).not.toContain('prices')
  })

  it("lists a local group's agent to its members only, and drops it once the grant goes", async () => {
    const granted = await seedMember()
    const other = await seedMember()
    await seedLocalGroup(db, 'group-a', [granted.membershipId])
    await grantLocal('group-a')

    const groups = await loadMemberGroups({ adapter, database: db }, granted.userId)
    expect(await listMemberAgents(db, groups!, request)).toEqual([
      {
        id: 'custom',
        name: 'Coder',
        description: null,
        icon: null,
        url: 'wss://coder.test/acp',
        category: 'sealed',
        capabilities: null,
        type: 'remote-acp',
        origin: 'admin',
      },
    ])
    expect(await agentIdsOf(other.userId)).toEqual([])

    await db.delete(orgResourceGrant)
    expect(await agentIdsOf(granted.userId)).toEqual([])
  })

  it('lists a SCIM group agent while the member is active on the connection', async () => {
    const member = await seedMember()
    await seedScimConnection(db, 'conn')
    const scimUserId = await seedScimMembership(db, 'conn', member.userId, 'scim-a')
    await db.insert(orgResourceGrant).values({
      id: crypto.randomUUID(),
      orgId,
      resourceType: 'agent',
      resourceId: 'custom',
      identityConnectionId: 'conn',
      scimGroupId: 'scim-a',
    })
    expect(await agentIdsOf(member.userId)).toEqual(['custom'])

    await db.update(scimUser).set({ active: false }).where(eq(scimUser.id, scimUserId))
    expect(await agentIdsOf(member.userId)).toEqual([])
  })

  it('hides a turned-off or removed admin agent even with a grant', async () => {
    const member = await seedMember()
    await seedLocalGroup(db, 'group-a', [member.membershipId])
    await grantLocal('group-a')
    await db.update(orgAgent).set({ enabled: false }).where(eq(orgAgent.id, 'custom'))
    expect(await agentIdsOf(member.userId)).toEqual([])
    await db.update(orgAgent).set({ enabled: true, deletedAt: new Date() }).where(eq(orgAgent.id, 'custom'))
    expect(await agentIdsOf(member.userId)).toEqual([])
  })

  it('lists a deployment agent with no grant, until it is turned off or removed', async () => {
    const member = await seedMember()
    await db.insert(orgProviderConnection).values({
      id: 'haystack-connection',
      orgId,
      name: 'Haystack',
      provider: 'haystack',
      url: 'https://haystack.test',
      origin: 'deployment',
    })
    await db.insert(orgAgent).values({
      id: 'pipeline',
      orgId,
      name: 'Pipeline',
      providerConnectionId: 'haystack-connection',
      origin: 'deployment',
      deploymentKey: 'research',
    })
    const groups = await loadMemberGroups({ adapter, database: db }, member.userId)
    expect(await listMemberAgents(db, groups!, request)).toMatchObject([
      {
        id: 'pipeline',
        url: 'wss://app.example.test/v1/haystack/ws?pipeline=research',
        type: 'managed-acp',
        origin: 'deployment',
      },
    ])

    await db.update(orgAgent).set({ enabled: false }).where(eq(orgAgent.id, 'pipeline'))
    expect(await agentIdsOf(member.userId)).toEqual([])
    await db.update(orgAgent).set({ enabled: true, deletedAt: new Date() }).where(eq(orgAgent.id, 'pipeline'))
    expect(await agentIdsOf(member.userId)).toEqual([])
  })

  describe('an imported pipeline', () => {
    const seedPipeline = async () => {
      const connectionId = await seedDeploymentConnection(db, { provider: 'haystack' })
      await seedDeploymentAgent(db, { slug: 'hr-docs', connectionId })
    }

    /** The agent ids of the three lists that must agree: what the member gets, their admin view, and the invite preview's. */
    const listedEverywhere = async (userId: string) => {
      const groups = await loadMemberGroups({ adapter, database: db }, userId)
      const ids = (items: { agent: { id: string } }[]) => items.map((item) => item.agent.id)
      return {
        member: await agentIdsOf(userId),
        memberAccess: ids(await listMemberAgentAccess(db, groups)),
        openAccess: ids(await listOpenAgentAccess(db)),
      }
    }
    const nowhere = { member: [], memberAccess: [], openAccess: [] }
    const everywhere = { member: ['hr-docs'], memberAccess: ['hr-docs'], openAccess: ['hr-docs'] }

    it('is listed for every member with no grant, as a managed agent', async () => {
      await seedPipeline()
      const first = await seedMember()
      const second = await seedMember()
      expect(await agentIdsOf(first.userId)).toEqual(['hr-docs'])
      expect(await agentIdsOf(second.userId)).toEqual(['hr-docs'])
    })

    it('is listed nowhere while its connection is off or removed', async () => {
      await seedPipeline()
      const member = await seedMember()
      expect(await listedEverywhere(member.userId)).toEqual(everywhere)
      await db.update(orgProviderConnection).set({ enabled: false })
      expect(await listedEverywhere(member.userId)).toEqual(nowhere)
      await db.update(orgProviderConnection).set({ enabled: true, deletedAt: new Date() })
      expect(await listedEverywhere(member.userId)).toEqual(nowhere)
    })

    it('is listed nowhere while ENABLED_AGENTS leaves it out', async () => {
      await seedPipeline()
      const member = await seedMember()
      const saved = process.env.ENABLED_AGENTS
      process.env.ENABLED_AGENTS = 'another-agent'
      clearSettingsCache()
      try {
        expect(await listedEverywhere(member.userId)).toEqual(nowhere)
        process.env.ENABLED_AGENTS = 'another-agent,hr-docs'
        clearSettingsCache()
        expect(await listedEverywhere(member.userId)).toEqual(everywhere)
      } finally {
        if (saved === undefined) {
          delete process.env.ENABLED_AGENTS
        } else {
          process.env.ENABLED_AGENTS = saved
        }
        clearSettingsCache()
      }
    })
  })

  it('makes a deployment agent with a stored URL remote, like every admin agent, and keeps its origin', async () => {
    const member = await seedMember()
    await db.insert(orgAgent).values({
      id: 'stored',
      orgId,
      name: 'Stored',
      url: 'wss://stored.test/acp',
      origin: 'deployment',
      deploymentKey: 'stored',
    })
    const groups = await loadMemberGroups({ adapter, database: db }, member.userId)
    expect(await listMemberAgents(db, groups!, request)).toMatchObject([
      { id: 'stored', url: 'wss://stored.test/acp', type: 'remote-acp', origin: 'deployment' },
    ])
  })

  it('gives a blocked member no groups to list agents for', async () => {
    const member = await seedMember()
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, member.userId))
    expect(await agentIdsOf(member.userId)).toBeNull()
  })
})
