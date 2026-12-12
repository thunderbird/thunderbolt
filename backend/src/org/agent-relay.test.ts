/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { orgAgent, orgResourceGrant, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { addTestMembership } from '@/test-utils/identity'
import { seedLocalGroup } from '@/test-utils/org-groups'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import * as access from './access'
import { createOrgAgentRelayCheck } from './agent-relay'

const orgId = getCurrentOrganizationId()
const agentUrl = 'wss://agent.example.test/acp'

describe('createOrgAgentRelayCheck', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let guard: ReturnType<typeof createOrgAgentRelayCheck>
  let grantedUserId: string
  let otherUserId: string

  const seedMember = async () => {
    const userId = crypto.randomUUID()
    await db.insert(user).values({ id: userId, name: 'Member', email: `${userId}@example.com` })
    return { userId, membershipId: (await addTestMembership(db, userId)).id }
  }

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    guard = createOrgAgentRelayCheck({ auth: createAuth(db), database: db })
    const granted = await seedMember()
    grantedUserId = granted.userId
    otherUserId = (await seedMember()).userId
    await seedLocalGroup(db, 'group-a', [granted.membershipId])
    await db.insert(orgAgent).values({ id: 'agent', orgId, name: 'Agent', url: agentUrl })
    await db
      .insert(orgResourceGrant)
      .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId: 'agent', localGroupId: 'group-a' })
  })

  afterEach(async () => {
    spyOn(access, 'loadMemberGroups').mockRestore()
    await cleanup()
  })

  it('allows a URL that is no org agent with no agent id, and a granted member with the agent id', async () => {
    expect(await guard(otherUserId, 'wss://personal.example.test/')).toStrictEqual({ allowed: true })
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: true, agentId: 'agent' })
  })

  it('names the oldest usable agent when two granted agents share the URL', async () => {
    await db.insert(orgAgent).values({ id: 'older', orgId, name: 'Older', url: agentUrl, createdAt: new Date(0) })
    await db
      .insert(orgResourceGrant)
      .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId: 'older', localGroupId: 'group-a' })
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: true, agentId: 'older' })

    await db.update(orgAgent).set({ enabled: false }).where(eq(orgAgent.id, 'older'))
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: true, agentId: 'agent' })
  })

  it('refuses a member without a grant, matching other spellings of the same URL', async () => {
    for (const target of [
      agentUrl,
      `${agentUrl}/`,
      `${agentUrl}?x=1`,
      `${agentUrl}?`,
      'wss://AGENT.example.test:443/acp#frag',
      'wss://someone:secret@agent.example.test/acp',
    ]) {
      expect(await guard(otherUserId, target)).toEqual({ allowed: false, agentId: 'agent', reason: 'NOT_GRANTED' })
    }
  })

  it('allows a granted member any spelling of the URL, but names the agent only for the exact address', async () => {
    for (const target of [agentUrl, 'wss://AGENT.example.test:443/acp#frag']) {
      expect(await guard(grantedUserId, target)).toEqual({ allowed: true, agentId: 'agent' })
    }
    for (const target of [
      `${agentUrl}?workspace=mine`,
      `${agentUrl}?`,
      `${agentUrl}/`,
      'wss://someone:secret@agent.example.test/acp',
    ]) {
      expect(await guard(grantedUserId, target)).toStrictEqual({ allowed: true })
    }
  })

  it('names the granted agent whose URL is the exact address when two differ only by a trailing slash', async () => {
    await db.insert(orgAgent).values({ id: 'slash', orgId, name: 'Slash', url: `${agentUrl}/`, createdAt: new Date(0) })
    await db
      .insert(orgResourceGrant)
      .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId: 'slash', localGroupId: 'group-a' })
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: true, agentId: 'agent' })
    expect(await guard(grantedUserId, `${agentUrl}/`)).toEqual({ allowed: true, agentId: 'slash' })
  })

  it('refuses a turned-off agent to everyone', async () => {
    await db.update(orgAgent).set({ enabled: false }).where(eq(orgAgent.id, 'agent'))
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: false, agentId: 'agent', reason: 'DISABLED' })
  })

  it('allows when one of two agents on the URL is usable', async () => {
    await db.insert(orgAgent).values({ id: 'twin', orgId, name: 'Twin', url: agentUrl, createdAt: new Date(0) })
    expect(await guard(grantedUserId, agentUrl)).toEqual({ allowed: true, agentId: 'agent' })
    expect(await guard(otherUserId, agentUrl)).toMatchObject({ allowed: false, reason: 'NOT_GRANTED' })
  })

  it('allows a refused URL once the agent is removed, or when it is a deployment agent', async () => {
    expect(await guard(otherUserId, agentUrl)).toMatchObject({ allowed: false })
    await db.update(orgAgent).set({ deletedAt: new Date() }).where(eq(orgAgent.id, 'agent'))
    expect(await guard(otherUserId, agentUrl)).toEqual({ allowed: true })

    await db.insert(orgAgent).values({ id: 'live', orgId, name: 'Live', url: 'wss://live.example.test/' })
    expect(await guard(otherUserId, 'wss://live.example.test/')).toMatchObject({ allowed: false })
    await db.update(orgAgent).set({ origin: 'deployment', deploymentKey: 'live' }).where(eq(orgAgent.id, 'live'))
    expect(await guard(otherUserId, 'wss://live.example.test/')).toEqual({ allowed: true })
  })

  it("loads the member's groups once however many agents match", async () => {
    await db.insert(orgAgent).values([
      { id: 'twin-1', orgId, name: 'Twin 1', url: agentUrl },
      { id: 'twin-2', orgId, name: 'Twin 2', url: `${agentUrl}/` },
    ])
    const loads = spyOn(access, 'loadMemberGroups')
    await guard(otherUserId, agentUrl)
    expect(loads).toHaveBeenCalledTimes(1)
  })
})
