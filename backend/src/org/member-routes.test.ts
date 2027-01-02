/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  inferenceUsage,
  organization,
  orgAgent,
  orgMcpServer,
  orgMembership,
  orgPolicy,
  orgSkill,
  orgUsageLimit,
  orgUsageQuota,
  session as sessionTable,
  user,
} from '@/db/schema'
import { signTestToken } from '@/test-utils/auth-token'
import { setUsageQuotas } from '@/test-utils/usage-quotas'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { orgPolicyDefaults, serializeOrgPolicy } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import type { MemberOrgSkill } from '@shared/org-skills'
import { type MemberUsageResponse, nextMonthStartUtc, usageLimitRatio } from '@shared/usage-limits'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { createOrgMcpServer } from './mcp-servers'
import * as accessModule from './access'
import * as skillsModule from './skills'

const responseKeys: (keyof OrgResourcesResponse)[] = ['policies', 'mcpServers', 'skills', 'agents']

describe('GET /v1/org/resources', () => {
  let harness: TestAppHandle
  let userId: string

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const getResources = (headers: Record<string, string> = authHeaders(harness.bearerToken)) =>
    harness.app.handle(new Request('http://localhost/v1/org/resources', { headers }))

  const resourcesOf = async (headers?: Record<string, string>) => {
    const response = await getResources(headers)
    expect(response.status).toBe(200)
    return (await response.json()) as OrgResourcesResponse
  }

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const patchPolicies = (body: Record<string, boolean>) =>
    harness.app.handle(
      new Request('http://localhost/v1/admin/policies', {
        method: 'PATCH',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )

  /** Headers for a session of a fresh anonymous user, as anonymous sign-in leaves one. */
  const anonymousHeaders = async () => {
    const now = new Date()
    const anonymousId = crypto.randomUUID()
    await harness.db
      .insert(user)
      .values({ id: anonymousId, name: 'Anonymous', email: `${anonymousId}@anonymous.test`, isAnonymous: true })
    const token = `anonymous-${anonymousId}`
    await harness.db.insert(sessionTable).values({
      id: crypto.randomUUID(),
      token,
      userId: anonymousId,
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      createdAt: now,
      updatedAt: now,
    })
    return authHeaders(signTestToken(token))
  }

  const createApiKey = async () => {
    const response = await harness.app.handle(
      new Request('http://localhost/v1/api/auth/api-key/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(harness.bearerToken) },
        body: JSON.stringify({}),
      }),
    )
    return ((await response.json()) as { key: string }).key
  }

  it('answers 401 without a session', async () => {
    const response = await getResources({})
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
  })

  it('answers a member with the default policies and empty lists, under exactly the response keys', async () => {
    const body = await resourcesOf()
    expect(body).toEqual({
      policies: orgPolicyDefaults,
      mcpServers: [],
      skills: [],
      agents: [],
    })
    expect(Object.keys(body).sort()).toEqual([...responseKeys].sort())
  })

  it("reflects an admin's policy change on the next read", async () => {
    await makeAdmin()
    expect((await patchPolicies({ personal_agents_allowed: false })).status).toBe(200)
    expect((await resourcesOf()).policies).toEqual({ ...orgPolicyDefaults, personal_agents_allowed: false })
  })

  it("answers an anonymous user with the default policies, never the org's", async () => {
    const skills = spyOn(skillsModule, 'listMemberSkills')
    try {
      await makeAdmin()
      expect((await patchPolicies({ personal_models_allowed: false })).status).toBe(200)

      const body = await resourcesOf(await anonymousHeaders())
      expect(body).toEqual({
        policies: orgPolicyDefaults,
        mcpServers: [],
        skills: [],
        agents: [],
      })
      expect(skills).not.toHaveBeenCalled()
    } finally {
      skills.mockRestore()
    }
  })

  it("refuses a blocked member's session and API key", async () => {
    const key = await createApiKey()
    expect((await getResources({ 'x-api-key': key })).status).toBe(200)

    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

    for (const headers of [authHeaders(harness.bearerToken), { 'x-api-key': key }]) {
      const response = await getResources(headers)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
    }
  })

  it('refuses a user with no membership', async () => {
    await harness.db.delete(orgMembership).where(eq(orgMembership.userId, userId))
    expect((await getResources()).status).toBe(401)
  })

  it("returns each module's rows", async () => {
    const skill: MemberOrgSkill = {
      id: 'skill-1',
      name: 'summarize',
      label: 'Summarize',
      description: null,
      instruction: 'Summarize.',
    }
    const lister = spyOn(skillsModule, 'listMemberSkills').mockResolvedValue([skill])
    try {
      expect((await resourcesOf()).skills).toEqual([skill])
      expect(lister).toHaveBeenCalledTimes(1)
    } finally {
      lister.mockRestore()
    }
  })

  it('lists the enabled, live org skills by slug, and none of another org', async () => {
    const orgId = getCurrentOrganizationId()
    await harness.db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    const skill = (id: string, fields: Partial<typeof orgSkill.$inferInsert> = {}) => ({
      id,
      orgId,
      name: id,
      label: `Label ${id}`,
      description: null,
      instruction: `Instruction ${id}.`,
      ...fields,
    })
    await harness.db
      .insert(orgSkill)
      .values([
        skill('zeta'),
        skill('alpha'),
        skill('off', { enabled: false }),
        skill('removed', { deletedAt: new Date() }),
        skill('theirs', { orgId: 'other-org' }),
      ])

    expect((await resourcesOf()).skills).toEqual([
      { id: 'alpha', name: 'alpha', label: 'Label alpha', description: null, instruction: 'Instruction alpha.' },
      { id: 'zeta', name: 'zeta', label: 'Label zeta', description: null, instruction: 'Instruction zeta.' },
    ])
    expect((await resourcesOf(await anonymousHeaders())).skills).toEqual([])
  })

  it('lists an enabled org MCP server with no key fields', async () => {
    const token = 'sk-test-member-mcp-WXYZ'
    const created = await createOrgMcpServer(
      harness.db,
      { name: 'Docs', type: 'http', url: 'https://mcp.example.com/mcp', token, actorId: userId },
      { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] },
    )
    const response = await getResources()
    const text = await response.text()
    expect((JSON.parse(text) as OrgResourcesResponse).mcpServers).toEqual([
      { id: created.id, name: 'Docs', type: 'http', url: 'https://mcp.example.com/mcp', viaProxy: true },
    ])
    expect(text).not.toContain(token)
    expect(text).not.toContain('WXYZ')
    expect(text).not.toContain('secret')

    await harness.db.update(orgMcpServer).set({ enabled: false }).where(eq(orgMcpServer.id, created.id))
    expect((await resourcesOf()).mcpServers).toEqual([])
  })

  describe('GET /v1/org/usage', () => {
    const rolling = { registeredFiveHourCents: 750, registeredSevenDayCents: 3_000 }

    beforeEach(async () => {
      await setUsageQuotas(harness.db, rolling)
    })

    const usageOf = async (headers: Record<string, string> = authHeaders(harness.bearerToken)) => {
      const response = await harness.app.handle(new Request('http://localhost/v1/org/usage', { headers }))
      expect(response.status).toBe(200)
      return ((await response.json()) as MemberUsageResponse).usage
    }

    const showUsage = () =>
      harness.db.insert(orgPolicy).values({
        orgId: getCurrentOrganizationId(),
        key: 'member_usage_visible',
        value: serializeOrgPolicy('member_usage_visible', true),
      })

    const spend = (cents: bigint, values: Partial<typeof inferenceUsage.$inferInsert> = {}) =>
      harness.db.insert(inferenceUsage).values({
        id: crypto.randomUUID(),
        userId,
        provider: 'openai',
        model: 'example-model',
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
        costNanoUsd: cents * 10_000_000n,
        ...values,
      })

    it('is hidden from members unless the org shows it, without reading their groups', async () => {
      const groups = spyOn(accessModule, 'loadMemberGroups')
      try {
        await spend(500n)
        expect(await usageOf()).toBeNull()
        expect(groups).not.toHaveBeenCalled()
      } finally {
        groups.mockRestore()
      }
    })

    it('shows the share used of each limit, counting what admission counts, without amounts', async () => {
      await showUsage()
      const [membership] = await harness.db
        .select({ id: orgMembership.id })
        .from(orgMembership)
        .where(eq(orgMembership.userId, userId))
      await harness.db.insert(orgUsageLimit).values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        membershipId: membership.id,
        monthlyLimitCents: 20_000,
      })
      await harness.db
        .insert(orgAgent)
        .values({ id: 'agent-1', orgId: getCurrentOrganizationId(), name: 'Researcher', url: 'wss://agent.test' })
      await spend(500n)
      // An agent turn counts toward the month only; a request still running counts everywhere.
      await spend(900n, { provider: 'agent', model: 'agent-1' })
      await spend(100n, { settled: false })
      await spend(4_000n, { createdAt: new Date('2000-01-01T00:00:00Z') })

      expect(await usageOf()).toEqual({
        fiveHour: usageLimitRatio(600n * 10_000_000n, rolling.registeredFiveHourCents),
        sevenDay: usageLimitRatio(600n * 10_000_000n, rolling.registeredSevenDayCents),
        month: 0.075,
        resetsAt: nextMonthStartUtc(new Date()).toISOString(),
      })
      await harness.db.update(orgUsageQuota).set({ monthFrom: sql`now()`, sevenDayFrom: sql`now()` })
      expect(await usageOf()).toEqual({
        fiveHour: 0.8,
        sevenDay: 0,
        month: 0,
        resetsAt: nextMonthStartUtc(new Date()).toISOString(),
      })
      await setUsageQuotas(harness.db, { registeredSevenDayCents: null })
      expect(await usageOf()).toMatchObject({ fiveHour: 0.8, sevenDay: null, month: 0 })
      await setUsageQuotas(harness.db, { registeredFiveHourCents: null })
      expect(await usageOf()).toMatchObject({ fiveHour: null, sevenDay: null, month: 0 })
    })

    it('leaves the rolling limits out until the member spends on a managed model', async () => {
      await showUsage()
      await harness.db
        .insert(orgAgent)
        .values({ id: 'agent-1', orgId: getCurrentOrganizationId(), name: 'Researcher', url: 'wss://agent.test' })
      expect(await usageOf()).toMatchObject({ fiveHour: null, sevenDay: null })

      await spend(900n, { provider: 'agent', model: 'agent-1' })
      expect(await usageOf()).toMatchObject({ fiveHour: null, sevenDay: null })

      // A spend too small to move the ratio still counts as use.
      await spend(0n, { costNanoUsd: 1n })
      expect(await usageOf()).toMatchObject({ fiveHour: 0, sevenDay: 0 })
    })

    it('keeps both rolling limits after spend in the last 7 days, even with none in the last 5 hours', async () => {
      await showUsage()
      await spend(500n, { createdAt: new Date(Date.now() - 6 * 60 * 60 * 1000) })

      expect(await usageOf()).toMatchObject({
        fiveHour: 0,
        sevenDay: usageLimitRatio(500n * 10_000_000n, rolling.registeredSevenDayCents),
      })
    })

    it('leaves the month out when no monthly limit applies', async () => {
      await showUsage()
      await spend(500n)

      expect((await usageOf())?.month).toBeNull()
    })

    it('answers null to an anonymous user', async () => {
      await showUsage()
      expect(await usageOf(await anonymousHeaders())).toBeNull()
    })
  })
})
