/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  organization,
  orgMcpServer,
  orgMembership,
  orgModel,
  orgProviderConnection,
  orgSkill,
  session as sessionTable,
  user,
} from '@/db/schema'
import { signTestToken } from '@/test-utils/auth-token'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { defaultModels } from '@shared/defaults/models'
import { orgPolicyDefaults } from '@shared/org-policies'
import type { OrgResourcesResponse } from '@shared/org-resources'
import type { MemberOrgSkill } from '@shared/org-skills'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createOrgProviderConnection, deleteOrgProviderConnection, updateOrgProviderConnection } from './connections'
import { createOrgMcpServer } from './mcp-servers'
import { createOrgModels, updateOrgModel } from './models'
import { seedOrgModels } from './seed-models'
import * as catalogModelsModule from './builtin-models'
import * as skillsModule from './skills'

const responseKeys: (keyof OrgResourcesResponse)[] = [
  'policies',
  'disabledCatalogModels',
  'models',
  'mcpServers',
  'skills',
  'agents',
]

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
      disabledCatalogModels: [],
      models: [],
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

  it("answers an anonymous user with the catalog switches and the default policies, never the org's", async () => {
    const disabled = spyOn(catalogModelsModule, 'listDisabledBuiltinModels').mockResolvedValue(['opus-5-5'])
    const skills = spyOn(skillsModule, 'listMemberSkills')
    try {
      await makeAdmin()
      expect((await patchPolicies({ personal_models_allowed: false })).status).toBe(200)

      const body = await resourcesOf(await anonymousHeaders())
      expect(body).toEqual({
        policies: orgPolicyDefaults,
        disabledCatalogModels: ['opus-5-5'],
        models: [],
        mcpServers: [],
        skills: [],
        agents: [],
      })
      expect(skills).not.toHaveBeenCalled()
    } finally {
      disabled.mockRestore()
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
      expect(lister.mock.calls[0][1]).toMatchObject({ userId, localGroupIds: [], scimGroups: [] })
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

  it('lists an enabled admin model with only the member fields, and none that is off, removed or a catalog switch', async () => {
    const key = 'sk-test-member-model-QRST'
    const deps = { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] }
    const connection = await createOrgProviderConnection(
      harness.db,
      { provider: 'anthropic', name: 'Anthropic', apiKey: key, actorId: userId },
      deps,
    )
    const [shown, off] = await createOrgModels(harness.db, {
      providerConnectionId: connection.id,
      models: [
        { model: 'claude-upstream-id', name: 'Claude', imageSupport: 'supported' },
        { model: 'claude-off', name: 'Off' },
      ],
      actorId: userId,
    })
    await updateOrgModel(harness.db, { id: off.id, patch: { enabled: false }, actorId: userId })
    await harness.db.insert(orgModel).values({
      id: 'catalog-switch',
      orgId: getCurrentOrganizationId(),
      origin: 'deployment',
      catalogModel: 'gpt-oss',
    })

    const text = await (await getResources()).text()
    const { models } = JSON.parse(text) as OrgResourcesResponse
    expect(models).toEqual([
      {
        id: shown.id,
        name: 'Claude',
        provider: 'anthropic',
        vendor: null,
        description: null,
        wire: 'anthropic',
        toolUsage: true,
        isConfidential: false,
        startWithReasoning: false,
        reasoningEffort: null,
        supportsParallelToolCalls: true,
        contextWindow: null,
        imageSupport: 'supported',
      },
    ])
    for (const leaked of [key, 'QRST', 'claude-upstream-id', 'api.anthropic.com', connection.id]) {
      expect(text).not.toContain(leaked)
    }

    await updateOrgProviderConnection(harness.db, { id: connection.id, enabled: false, actorId: userId }, deps)
    expect((await resourcesOf()).models).toEqual([])
    await updateOrgProviderConnection(harness.db, { id: connection.id, enabled: true, actorId: userId }, deps)
    expect((await resourcesOf()).models).toHaveLength(1)
    expect((await resourcesOf(await anonymousHeaders())).models).toEqual([])
    await deleteOrgProviderConnection(harness.db, { id: connection.id, actorId: userId })
    expect((await resourcesOf()).models).toEqual([])
  })

  describe('built-in models', () => {
    const opusSlug = defaultModels.find(({ provider }) => provider === 'thunderbolt')!.model
    const tinfoilSlug = defaultModels.find(({ provider }) => provider === 'tinfoil')!.model
    const edit = (slug: string, set: Partial<typeof orgModel.$inferInsert>) =>
      harness.db.update(orgModel).set(set).where(eq(orgModel.catalogModel, slug))
    const addConnection = (provider: 'anthropic' | 'tinfoil') =>
      harness.db.insert(orgProviderConnection).values({
        id: `conn-${provider}`,
        orgId: getCurrentOrganizationId(),
        provider,
        name: provider,
        url: `https://${provider}.example.test`,
        origin: 'deployment',
      })
    const denied = async (headers?: Record<string, string>) => (await resourcesOf(headers)).disabledCatalogModels

    it('lists nothing while no admin changed a built-in model, with or without a key set', async () => {
      await seedOrgModels(harness.db)
      expect(await denied()).toEqual([])
      expect(await denied(await anonymousHeaders())).toEqual([])
      await addConnection('anthropic')
      await addConnection('tinfoil')
      await seedOrgModels(harness.db)
      expect(await denied()).toEqual([])
      expect(await denied(await anonymousHeaders())).toEqual([])
    })

    it('lists a removed or turned-off model for members and anonymous users alike', async () => {
      await seedOrgModels(harness.db)
      await edit(opusSlug, { enabled: false })
      await edit(tinfoilSlug, { deletedAt: new Date() })
      const expected = [opusSlug, tinfoilSlug].sort()
      expect((await denied()).sort()).toEqual(expected)
      expect((await denied(await anonymousHeaders())).sort()).toEqual(expected)
    })

    it('lists the models of a removed or turned-off connection, and none with no connection at all', async () => {
      await addConnection('anthropic')
      await addConnection('tinfoil')
      await seedOrgModels(harness.db)
      await harness.db
        .update(orgProviderConnection)
        .set({ deletedAt: new Date() })
        .where(eq(orgProviderConnection.provider, 'anthropic'))
      await harness.db
        .update(orgProviderConnection)
        .set({ enabled: false })
        .where(eq(orgProviderConnection.provider, 'tinfoil'))
      expect(await denied()).toEqual(defaultModels.map(({ model }) => model))
    })

    it('lists a members-only model for an anonymous user and not for a member', async () => {
      await seedOrgModels(harness.db)
      await edit(opusSlug, { visibility: 'members' })
      expect(await denied()).toEqual([])
      expect(await denied(await anonymousHeaders())).toEqual([opusSlug])
    })

    it('lists an admin model added on a deployment connection', async () => {
      await addConnection('anthropic')
      const [added] = await createOrgModels(harness.db, {
        providerConnectionId: 'conn-anthropic',
        models: [{ model: 'claude-on-deployment', name: 'On deployment' }],
        actorId: userId,
      })
      expect((await resourcesOf()).models.map(({ id }) => id)).toEqual([added.id])
    })

    it('shows an anonymous user only the admin models open to everyone', async () => {
      const connection = await createOrgProviderConnection(
        harness.db,
        { provider: 'anthropic', name: 'Anthropic', apiKey: 'sk-test-anon-model-ABCD', actorId: userId },
        { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] },
      )
      const [open, closed] = await createOrgModels(harness.db, {
        providerConnectionId: connection.id,
        models: [
          { model: 'claude-open', name: 'Open' },
          { model: 'claude-closed', name: 'Closed' },
        ],
        actorId: userId,
      })
      await harness.db.update(orgModel).set({ visibility: 'everyone' }).where(eq(orgModel.id, open.id))

      const ids = async (headers?: Record<string, string>) => (await resourcesOf(headers)).models.map(({ id }) => id)
      expect(await ids(await anonymousHeaders())).toEqual([open.id])
      expect((await ids()).sort()).toEqual([open.id, closed.id].sort())
    })
  })

  it('answers a failed catalog read with a 500, and keeps answering', async () => {
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    const disabled = spyOn(catalogModelsModule, 'listDisabledBuiltinModels').mockRejectedValue(
      new Error('database down'),
    )
    try {
      expect((await getResources()).status).toBe(500)
      expect((await getResources(await anonymousHeaders())).status).toBe(500)
    } finally {
      disabled.mockRestore()
      quiet.mockRestore()
    }
    expect((await getResources()).status).toBe(200)
  })
})
