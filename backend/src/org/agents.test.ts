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
import { seedHaystackAgent } from '@/test-utils/deployment-connections'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimMembership } from '@/test-utils/org-groups'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { loadMemberGroups } from './access'
import { listMemberAgents } from './agents'
import { listMemberAgentAccess } from './grants'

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
        url: expect.stringMatching(/^wss:\/\/app\.example\.test\/v1\/org\/agents\/ws\?agent=custom&rev=[\w-]{16}$/),
        category: 'sealed',
        capabilities: null,
        type: 'managed-acp',
        origin: 'admin',
      },
    ])
    expect(await agentIdsOf(other.userId)).toEqual([])

    await db.delete(orgResourceGrant)
    expect(await agentIdsOf(granted.userId)).toEqual([])
  })

  it("points an admin agent at this backend's route, never at the agent's own address", async () => {
    const granted = await seedMember()
    await seedLocalGroup(db, 'group-a', [granted.membershipId])
    await grantLocal('group-a')
    const groups = (await loadMemberGroups({ adapter, database: db }, granted.userId))!
    const routeUrl = async () => (await listMemberAgents(db, groups, request))[0].url

    const first = await routeUrl()
    expect(JSON.stringify(await listMemberAgents(db, groups, request))).not.toContain('coder.test')
    // Name, description, category and a new probe snapshot leave the URL alone, so the app keeps its sessions.
    await db
      .update(orgAgent)
      .set({ name: 'Renamed', description: 'New', category: 'extensible', capabilitiesProbedAt: new Date() })
      .where(eq(orgAgent.id, 'custom'))
    expect(await routeUrl()).toBe(first)
    // A new address changes it, which makes the app drop the agent's sessions.
    await db.update(orgAgent).set({ url: 'wss://coder.test/moved' }).where(eq(orgAgent.id, 'custom'))
    const moved = await routeUrl()
    expect(moved).not.toBe(first)
    expect(new URL(moved).searchParams.get('agent')).toBe('custom')
  })

  it("keys the URL's revision with the server secret, so a guess of the agent's address can't be checked", async () => {
    const granted = await seedMember()
    await seedLocalGroup(db, 'group-a', [granted.membershipId])
    await grantLocal('group-a')
    const groups = (await loadMemberGroups({ adapter, database: db }, granted.userId))!
    const saved = process.env.BETTER_AUTH_SECRET
    const revisionWith = async (secret: string) => {
      process.env.BETTER_AUTH_SECRET = secret
      clearSettingsCache()
      return new URL((await listMemberAgents(db, groups, request))[0].url).searchParams.get('rev')
    }
    try {
      expect(await revisionWith('first-test-secret-0123456789abcdef')).not.toBe(
        await revisionWith('second-test-secret-0123456789abcdef'),
      )
    } finally {
      if (saved === undefined) {
        delete process.env.BETTER_AUTH_SECRET
      } else {
        process.env.BETTER_AUTH_SECRET = saved
      }
      clearSettingsCache()
    }
  })

  it("puts every managed agent's URL on the request's host", async () => {
    const member = await seedMember()
    await seedLocalGroup(db, 'group-a', [member.membershipId])
    await grantLocal('group-a')
    await seedHaystackAgent(db)
    await grantLocal('group-a', 'rag')
    const groups = (await loadMemberGroups({ adapter, database: db }, member.userId))!
    const managed = (await listMemberAgents(db, groups, request)).filter((agent) => agent.type === 'managed-acp')
    expect(managed.map((agent) => agent.origin).sort()).toEqual(['admin', 'admin'])
    for (const agent of managed) {
      expect(new URL(agent.url).host).toBe('app.example.test')
    }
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

  it('lists a granted pipeline only while its workspace is available', async () => {
    const member = await seedMember()
    await seedHaystackAgent(db)
    await seedLocalGroup(db, 'group-a', [member.membershipId])
    const groups = (await loadMemberGroups({ adapter, database: db }, member.userId))!
    expect(await listMemberAgents(db, groups, request)).toEqual([])
    await grantLocal('group-a', 'rag')
    expect(await listMemberAgents(db, groups, request)).toMatchObject([
      {
        id: 'rag',
        url: expect.stringMatching(/^wss:\/\/app\.example\.test\/v1\/haystack\/ws\?agent=rag&rev=[\w-]{16}$/),
        type: 'managed-acp',
        origin: 'admin',
      },
    ])
    expect(await listMemberAgentAccess(db, groups)).toHaveLength(1)
    for (const change of [{ enabled: false }, { enabled: true, deletedAt: new Date() }]) {
      await db.update(orgProviderConnection).set(change)
      expect(await listMemberAgents(db, groups, request)).toEqual([])
      expect(await listMemberAgentAccess(db, groups)).toEqual([])
    }
  })

  it("changes a pipeline's URL when its workspace or pipeline settings change, and only then", async () => {
    const member = await seedMember()
    await seedHaystackAgent(db)
    await seedLocalGroup(db, 'group-a', [member.membershipId])
    await grantLocal('group-a', 'rag')
    const groups = (await loadMemberGroups({ adapter, database: db }, member.userId))!
    const routeUrl = async () => (await listMemberAgents(db, groups, request))[0].url
    const first = await routeUrl()
    await db.update(orgAgent).set({ name: 'Renamed', description: 'New' }).where(eq(orgAgent.id, 'rag'))
    expect(await routeUrl()).toBe(first)
    const config = { pipelineName: 'other', pipelineId: 'rag-uuid', supportedContent: { text: true, files: false } }
    await db.update(orgAgent).set({ config }).where(eq(orgAgent.id, 'rag'))
    const renamedPipeline = await routeUrl()
    expect(renamedPipeline).not.toBe(first)
    const secondConnection = crypto.randomUUID()
    await db.insert(orgProviderConnection).values({
      id: secondConnection,
      orgId,
      provider: 'haystack',
      name: 'Second',
      url: 'https://haystack.test/api/v1/workspaces/second',
    })
    await db.update(orgAgent).set({ providerConnectionId: secondConnection }).where(eq(orgAgent.id, 'rag'))
    expect(await routeUrl()).not.toBe(renamedPipeline)
  })

  it('gives a blocked member no groups to list agents for', async () => {
    const member = await seedMember()
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, member.userId))
    expect(await agentIdsOf(member.userId)).toBeNull()
  })
})
