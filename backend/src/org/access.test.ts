/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import {
  identityConnection,
  localGroup,
  localGroupMember,
  membershipSource,
  orgAgent,
  orgMembership,
  orgProviderConnection,
  orgResourceGrant,
  scimGroup,
  scimGroupMember,
  scimUser,
  user,
} from '@/db/schema'
import type { AuthAdapter } from '@/identity/access'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { canUseOrgResource, grantedResourceIds, loadMemberGroups, type OrgResourceType } from './access'

const orgId = getCurrentOrganizationId()

describe('org resource access', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let adapter: AuthAdapter

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    adapter = (await createAuth(db).$context).adapter
    await db.insert(orgAgent).values([
      { id: 'custom-agent', orgId, name: 'Coder', url: 'wss://agent.test' },
      { id: 'other-agent', orgId, name: 'Writer', url: 'wss://writer.test' },
    ])
  })

  afterEach(async () => {
    await cleanup()
  })

  const deps = () => ({ adapter, database: db })
  const groupsOf = (userId: string) => loadMemberGroups(deps(), userId)
  const canUse = (userId: string, type: OrgResourceType, id: string) => canUseOrgResource(deps(), userId, { type, id })
  const agentIdsOf = async (userId: string) => {
    const groups = await groupsOf(userId)
    return groups ? (await grantedResourceIds(db, groups, 'agent')).sort() : null
  }

  type SourceSeed = { kind: 'local' | 'scim'; identityConnectionId?: string; status?: 'active' | 'removed' }

  const seedMember = async (sources: SourceSeed[] = [{ kind: 'local' }]) => {
    const userId = crypto.randomUUID()
    await db.insert(user).values({ id: userId, name: 'Member', email: `${userId}@example.com` })
    const membershipId = crypto.randomUUID()
    await db.insert(orgMembership).values({ id: membershipId, orgId, userId })
    for (const source of sources) {
      await db.insert(membershipSource).values({ id: crypto.randomUUID(), orgId, membershipId, ...source })
    }
    return { userId, membershipId }
  }

  const seedLocalGroup = async (id: string, membershipIds: string[]) => {
    await db.insert(localGroup).values({ id, orgId, name: id })
    for (const membershipId of membershipIds) {
      await db.insert(localGroupMember).values({ id: crypto.randomUUID(), orgId, localGroupId: id, membershipId })
    }
  }

  const seedScimConnection = (id: string) =>
    db.insert(identityConnection).values({ id, orgId, name: id, scimConnectionId: `scim-${id}` })

  /** A SCIM record for the user on the connection, in the group, as the SCIM plugin writes them. */
  const seedScimMembership = async (connectionId: string, userId: string, groupId: string) => {
    const now = new Date()
    const key = crypto.randomUUID()
    const scimConnectionId = `scim-${connectionId}`
    const scimUserId = `scim-user-${key}`
    await db.insert(scimUser).values({
      id: scimUserId,
      connectionId: scimConnectionId,
      provisioningDomainId: orgId,
      userId,
      connectionUserKey: key,
      userName: key,
      userNameKey: key,
      primaryEmail: `${key}@corp.test`,
      workEmailValueIndex: `${key}@corp.test`,
      emailValueIndex: `${key}@corp.test`,
      displayName: 'Member',
      formattedName: 'Member',
      serializedEmails: '[]',
      active: true,
      orderKey: key,
      createdAt: now,
      updatedAt: now,
    })
    await db
      .insert(scimGroup)
      .values({
        id: groupId,
        connectionId: scimConnectionId,
        provisioningDomainId: orgId,
        displayName: groupId,
        displayNameKey: groupId,
        orderKey: groupId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
    await db.insert(scimGroupMember).values({
      id: crypto.randomUUID(),
      connectionId: scimConnectionId,
      groupId,
      scimUserId,
      membershipKey: key,
      createdAt: now,
    })
    return scimUserId
  }

  const grantToLocalGroup = (resourceId: string, localGroupId: string) =>
    db
      .insert(orgResourceGrant)
      .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId, localGroupId })

  const grantToScimGroup = (resourceId: string, identityConnectionId: string, scimGroupId: string) =>
    db.insert(orgResourceGrant).values({
      id: crypto.randomUUID(),
      orgId,
      resourceType: 'agent',
      resourceId,
      identityConnectionId,
      scimGroupId,
    })

  it('gives a granted local group’s member the agent, and no one outside it', async () => {
    const member = await seedMember()
    const outsider = await seedMember()
    await seedLocalGroup('engineering', [member.membershipId])
    await grantToLocalGroup('custom-agent', 'engineering')

    expect(await groupsOf(member.userId)).toEqual({
      userId: member.userId,
      membershipId: member.membershipId,
      localGroupIds: ['engineering'],
      scimGroups: [],
    })
    expect(await agentIdsOf(member.userId)).toEqual(['custom-agent'])
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(true)
    expect(await canUse(member.userId, 'agent', 'other-agent')).toBe(false)
    expect(await agentIdsOf(outsider.userId)).toEqual([])
    expect(await canUse(outsider.userId, 'agent', 'custom-agent')).toBe(false)
  })

  it('opens an agent the deployment ships to every member with access, with no grant', async () => {
    await db.insert(orgProviderConnection).values({
      id: 'haystack',
      orgId,
      provider: 'haystack',
      name: 'Haystack',
      url: 'https://haystack.test',
      origin: 'deployment',
    })
    await db.insert(orgAgent).values({
      id: 'pipeline-agent',
      orgId,
      name: 'Pipeline',
      providerConnectionId: 'haystack',
      origin: 'deployment',
      deploymentKey: 'pipeline-1',
    })
    const member = await seedMember()
    expect(await canUse(member.userId, 'agent', 'pipeline-agent')).toBe(true)
    expect(await canUse(member.userId, 'agent', 'missing-agent')).toBe(false)
  })

  it('opens a deleted agent to no one, granted or not', async () => {
    const member = await seedMember()
    await seedLocalGroup('engineering', [member.membershipId])
    await grantToLocalGroup('custom-agent', 'engineering')
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(true)

    await db.update(orgAgent).set({ deletedAt: new Date() }).where(eq(orgAgent.id, 'custom-agent'))
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(false)
  })

  it('opens models, skills, connections and MCP servers to every member with access', async () => {
    const member = await seedMember()
    for (const type of ['model', 'skill', 'connection', 'mcp_server'] as const) {
      expect(await canUse(member.userId, type, 'any-id')).toBe(true)
    }
  })

  it('gives a granted SCIM group’s member the agent while that connection provisions them', async () => {
    await seedScimConnection('okta')
    const member = await seedMember([{ kind: 'local' }, { kind: 'scim', identityConnectionId: 'okta' }])
    await seedScimMembership('okta', member.userId, 'okta-engineering')
    await grantToScimGroup('custom-agent', 'okta', 'okta-engineering')

    expect((await groupsOf(member.userId))?.scimGroups).toEqual([
      { identityConnectionId: 'okta', scimGroupId: 'okta-engineering' },
    ])
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(true)

    for (const status of ['scim_retiring', 'scim_retired', 'retired'] as const) {
      await db.update(identityConnection).set({ status }).where(eq(identityConnection.id, 'okta'))
      expect((await groupsOf(member.userId))?.scimGroups).toEqual([])
      expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(false)
    }
  })

  it('drops a connection’s SCIM groups once it deactivates the user, while another source keeps them in', async () => {
    await seedScimConnection('okta')
    await seedScimConnection('entra')
    const member = await seedMember([
      { kind: 'scim', identityConnectionId: 'okta' },
      { kind: 'scim', identityConnectionId: 'entra' },
    ])
    await seedScimMembership('okta', member.userId, 'okta-engineering')
    const entraRecord = await seedScimMembership('entra', member.userId, 'entra-engineering')
    await grantToScimGroup('custom-agent', 'okta', 'okta-engineering')
    await grantToScimGroup('other-agent', 'entra', 'entra-engineering')
    expect(await agentIdsOf(member.userId)).toEqual(['custom-agent', 'other-agent'])

    await db.update(scimUser).set({ active: false }).where(eq(scimUser.id, entraRecord))
    await db
      .update(membershipSource)
      .set({ status: 'suspended' })
      .where(eq(membershipSource.identityConnectionId, 'entra'))

    expect(await agentIdsOf(member.userId)).toEqual(['custom-agent'])
    expect(await canUse(member.userId, 'agent', 'other-agent')).toBe(false)
  })

  it('gives a removed or blocked member nothing, even the open types', async () => {
    const removed = await seedMember([{ kind: 'local', status: 'removed' }])
    const blocked = await seedMember()
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, blocked.membershipId))
    await seedLocalGroup('engineering', [removed.membershipId, blocked.membershipId])
    await grantToLocalGroup('custom-agent', 'engineering')

    for (const { userId } of [removed, blocked]) {
      expect(await groupsOf(userId)).toBeNull()
      expect(await canUse(userId, 'agent', 'custom-agent')).toBe(false)
      expect(await canUse(userId, 'model', 'any-model')).toBe(false)
    }
  })

  it('gives an anonymous user nothing', async () => {
    await db.insert(user).values({ id: 'anonymous', name: 'Anonymous', email: 'anon@example.com', isAnonymous: true })
    expect(await groupsOf('anonymous')).toBeNull()
    expect(await canUse('anonymous', 'model', 'any-model')).toBe(false)
  })

  it('applies a removed grant on the very next call', async () => {
    const member = await seedMember()
    await seedLocalGroup('engineering', [member.membershipId])
    await grantToLocalGroup('custom-agent', 'engineering')
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(true)

    await db.delete(orgResourceGrant).where(eq(orgResourceGrant.resourceId, 'custom-agent'))
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(false)
  })

  it('removes a local group’s grants with the group', async () => {
    const member = await seedMember()
    await seedLocalGroup('engineering', [member.membershipId])
    await grantToLocalGroup('custom-agent', 'engineering')

    await db.delete(localGroup).where(eq(localGroup.id, 'engineering'))
    expect(await db.select().from(orgResourceGrant)).toEqual([])
    expect(await canUse(member.userId, 'agent', 'custom-agent')).toBe(false)
  })

  it('finds a SCIM group’s grants by connection and group', async () => {
    await seedScimConnection('okta')
    await grantToScimGroup('custom-agent', 'okta', 'okta-engineering')
    await grantToScimGroup('other-agent', 'okta', 'okta-engineering')
    await grantToScimGroup('other-agent', 'okta', 'okta-sales')

    const rows = await db
      .select({ resourceId: orgResourceGrant.resourceId })
      .from(orgResourceGrant)
      .where(
        and(eq(orgResourceGrant.identityConnectionId, 'okta'), eq(orgResourceGrant.scimGroupId, 'okta-engineering')),
      )
    expect(rows.map((row) => row.resourceId).sort()).toEqual(['custom-agent', 'other-agent'])
  })
})
