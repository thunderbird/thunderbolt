/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  auditEvent,
  identityConnection,
  inferencePrices,
  inferenceUsage,
  orgAgent,
  orgMembership,
  orgProviderConnection,
  orgResourceGrant,
  user,
} from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { recordAgentUsage } from '@/inference/usage-ledger'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import {
  type FakeAcpAgent,
  fakeAcpInitializeResult,
  fakeAcpNewSessionResult,
  startFakeAcpAgent,
} from '@/test-utils/fake-acp-agent'
import { grantTestAdmin, insertTestUsers } from '@/test-utils/identity'
import { seedLocalGroup, seedScimConnection, seedScimGroup, seedScimMembership } from '@/test-utils/org-groups'
import type {
  AdminOrgAgent,
  ConnectionOrgAgentGrant,
  GroupOrgAgentGrant,
  MemberOrgAgentAccess,
} from '@shared/org-agents'
import { maxOrgModelPriceUsdPerMTok } from '@shared/org-models'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq, like, ne } from 'drizzle-orm'

const orgId = getCurrentOrganizationId()

describe('/v1/admin/org-agents', () => {
  let harness: TestAppHandle
  let userId: string
  let agent: FakeAcpAgent
  let spies: ConsoleSpies

  beforeAll(() => {
    spies = setupConsoleSpy()
  })

  afterAll(() => {
    spies.restore()
  })

  beforeEach(async () => {
    harness = await createAdminTestApp()
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
    agent = startFakeAcpAgent()
  })

  afterEach(async () => {
    await agent.stop()
    await harness.cleanup()
  })

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const call = (method: string, path: string, body?: unknown, headers = authHeaders(harness.bearerToken)) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/org-agents${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )

  const create = async (body: Record<string, unknown> = {}) => {
    const response = await call('POST', '', { url: `${agent.url}/Helper`, category: 'sealed', grants: [], ...body })
    expect(response.status).toBe(200)
    return (await response.json()) as AdminOrgAgent
  }

  const events = (action: string) =>
    harness.db
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.action, action as typeof auditEvent.$inferSelect.action))

  const errorCode = async (response: Response) => ((await response.json()) as { code: string }).code

  describe('Haystack pipelines', () => {
    const haystack = { connectionId: 'workspace', pipelineId: 'abc', pipelineName: 'docs', files: true }
    const body = { name: 'Docs', category: 'sealed', grants: [], haystack }
    const seedWorkspace = (values: Partial<typeof orgProviderConnection.$inferInsert> = {}) =>
      harness.db.insert(orgProviderConnection).values({
        id: 'workspace',
        orgId,
        provider: 'haystack',
        name: 'Docs',
        url: 'https://example.test/api/v1/workspaces/docs',
        ...values,
      })

    it('registers and edits a pipeline without probing, and refuses a server URL or prices', async () => {
      await makeAdmin()
      await seedWorkspace()
      const response = await call('POST', '', body)
      expect(response.status).toBe(200)
      const saved: AdminOrgAgent = await response.json()
      expect(saved).toMatchObject({
        url: null,
        haystack,
        prices: null,
        capabilities: { promptCapabilities: { embeddedContext: true } },
      })
      const path = `/${saved.id}`
      expect((await call('PATCH', path, { url: agent.url })).status).toBe(400)
      expect((await call('PATCH', path, { prices: { input: 1, output: 2 } })).status).toBe(400)
      const updated = await call('PATCH', path, { haystack: { ...haystack, files: false } })
      expect(await updated.json()).toMatchObject({ haystack: { files: false } })
      const [event] = (await events('org_agent.updated')).filter((row) => row.targetId === saved.id)
      expect(event.metadata).toEqual({ pipelineChanged: true })
      expect(await (await call('POST', `${path}/probe`)).json()).toMatchObject({
        capabilities: { promptCapabilities: { embeddedContext: false } },
      })
      await harness.db.update(orgProviderConnection).set({ enabled: false })
      expect((await call('POST', '', body)).status).toBe(404)
    })

    it('records the connection, not a URL origin, in the created event', async () => {
      await makeAdmin()
      await seedWorkspace()
      const saved: AdminOrgAgent = await (await call('POST', '', body)).json()
      const [event] = (await events('org_agent.created')).filter((row) => row.targetId === saved.id)
      expect(event.metadata).toEqual({ name: 'Docs', category: 'sealed', connectionId: 'workspace' })
    })

    it('refuses a deployment-origin or non-Haystack connection with a 404', async () => {
      await makeAdmin()
      await seedWorkspace({ origin: 'deployment' })
      const deployment = await call('POST', '', body)
      expect(deployment.status).toBe(404)
      expect(await errorCode(deployment)).toBe('ORG_CONNECTION_NOT_FOUND')
      await harness.db.update(orgProviderConnection).set({ origin: 'admin', provider: 'custom' })
      expect((await call('POST', '', body)).status).toBe(404)
      expect(await harness.db.select().from(orgAgent)).toEqual([])
    })

    it('requires a name, and refuses a body with both a URL and a pipeline', async () => {
      await makeAdmin()
      await seedWorkspace()
      const blank = await call('POST', '', { ...body, name: '  ' })
      expect(blank.status).toBe(400)
      expect(await errorCode(blank)).toBe('ORG_AGENT_NAME_REQUIRED')
      expect((await call('POST', '', { ...body, url: agent.url })).status).toBe(422)
    })
  })

  it('creates an agent from its probe, naming it after the reported title', async () => {
    await makeAdmin()
    const created = await create({ name: '' })
    expect(created).toMatchObject({
      name: 'Helper',
      description: null,
      url: `${agent.url}/Helper`,
      category: 'sealed',
      enabled: true,
      grants: [],
      capabilities: { protocolVersion: 1, modes: [{ id: 'ask' }, { id: 'code' }] },
    })
    expect(created.capabilitiesProbedAt).not.toBeNull()
    expect(await events('org_agent.created')).toMatchObject([
      {
        targetId: created.id,
        metadata: { name: 'Helper', category: 'sealed', urlOrigin: agent.url },
      },
    ])
    const list = (await (await call('GET', '')).json()) as { items: AdminOrgAgent[] }
    expect(list.items.map((item) => item.id)).toEqual([created.id])
  })

  it('trims and cuts a reported title, and refuses one that is only spaces', async () => {
    await makeAdmin()
    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? { result: { ...fakeAcpInitializeResult(path), agentInfo: { name: 'x', title: `  ${'t'.repeat(150)}  ` } } }
        : { result: fakeAcpNewSessionResult }
    expect((await create()).name).toBe('t'.repeat(100))

    agent.state.respond = (request, path) =>
      request.method === 'initialize'
        ? { result: { ...fakeAcpInitializeResult(path), agentInfo: { name: '   ', title: '   ' } } }
        : { result: fakeAcpNewSessionResult }
    const response = await call('POST', '', { url: agent.url, category: 'sealed', grants: [] })
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('ORG_AGENT_NAME_REQUIRED')
  })

  it('leaves no row and no event when the probe fails', async () => {
    await makeAdmin()
    agent.state.respond = () => ({ frames: ['not json'] })
    const response = await call('POST', '', { url: agent.url, category: 'sealed', grants: [] })
    expect(response.status).toBe(422)
    expect(await errorCode(response)).toBe('ORG_AGENT_NOT_ACP')
    expect(await harness.db.select().from(orgAgent)).toEqual([])
    expect(await events('org_agent.created')).toEqual([])
  })

  it('renames without probing, and turning it off records the change', async () => {
    await makeAdmin()
    const created = await create({ name: 'First' })
    const probes = agent.requests.length

    const renamed = await call('PATCH', `/${created.id}`, { name: 'Second' })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as AdminOrgAgent).name).toBe('Second')
    await call('PATCH', `/${created.id}`, { enabled: false })
    expect(agent.requests.length).toBe(probes)

    const updates = await events('org_agent.updated')
    expect(updates.map((event) => event.changes)).toEqual([
      { name: { from: 'First', to: 'Second' } },
      { enabled: { from: true, to: false } },
    ])
  })

  it('records nothing for a change that changes nothing', async () => {
    await makeAdmin()
    const created = await create({ name: 'Same' })
    expect((await call('PATCH', `/${created.id}`, { name: 'Same', category: 'sealed' })).status).toBe(200)
    expect(await events('org_agent.updated')).toEqual([])
  })

  describe('prices', () => {
    const priceRow = async (id: string) => {
      const [row] = await harness.db
        .select()
        .from(inferencePrices)
        .where(and(eq(inferencePrices.provider, 'agent'), eq(inferencePrices.model, id)))
      return row
    }

    it('stores the price sent on create under the agent id, and reads it back for the ledger', async () => {
      await makeAdmin()
      const prices = { input: 2.5, output: 3, cacheRead: 0.25 }
      const created = await create({ prices })
      expect(created.prices).toEqual(prices)
      expect(((await (await call('GET', `/${created.id}`)).json()) as AdminOrgAgent).prices).toEqual(prices)
      expect(await priceRow(created.id)).toMatchObject({
        inputNanoUsdPerToken: 2_500n,
        outputNanoUsdPerToken: 3_000n,
        cacheReadNanoUsdPerToken: 250n,
      })
      expect((await events('org_agent.updated')).map((event) => event.changes)).toEqual([
        { prices: { from: null, to: prices } },
      ])
    })

    it('keeps an omitted cache price and clears it on null', async () => {
      await makeAdmin()
      const created = await create({ prices: { input: 1, output: 2, cacheRead: 0 } })
      const prices = { input: 3, output: 2 }
      const kept = await call('PATCH', `/${created.id}`, { prices })
      expect(await kept.json()).toMatchObject({ prices: { ...prices, cacheRead: 0 } })
      const cleared = await call('PATCH', `/${created.id}`, { prices: { ...prices, cacheRead: null } })
      expect(await cleared.json()).toMatchObject({ prices: { ...prices, cacheRead: null } })
      expect((await priceRow(created.id)).cacheReadNanoUsdPerToken).toBeNull()
    })

    it('reads null when no price was sent, and writes no row', async () => {
      await makeAdmin()
      const created = await create()
      expect(created.prices).toBeNull()
      expect(await priceRow(created.id)).toBeUndefined()
      expect(await events('org_agent.updated')).toEqual([])
      const priced = await create({ name: 'Zed', prices: { input: 1, output: 2 } })
      const list = (await (await call('GET', '')).json()) as { items: AdminOrgAgent[] }
      expect(list.items.map(({ id, prices }) => [id, prices])).toEqual([
        [created.id, null],
        [priced.id, { input: 1, output: 2, cacheRead: null }],
      ])
    })

    it('changes only the price with one audit event, and nothing for the same price again', async () => {
      await makeAdmin()
      const created = await create({ prices: { input: 2.5, output: 3 } })
      const updated = await call('PATCH', `/${created.id}`, { prices: { input: 5, output: 0 } })
      expect(updated.status).toBe(200)
      expect(((await updated.json()) as AdminOrgAgent).prices).toEqual({ input: 5, output: 0, cacheRead: null })
      expect((await call('PATCH', `/${created.id}`, { prices: { input: 5, output: 0 } })).status).toBe(200)
      // The query has no order: match each event by its change.
      const updates = await events('org_agent.updated')
      expect(updates).toHaveLength(2)
      expect(updates).toContainEqual(
        expect.objectContaining({
          changes: { prices: { from: null, to: { input: 2.5, output: 3, cacheRead: null } } },
        }),
      )
      expect(updates).toContainEqual(
        expect.objectContaining({
          changes: {
            prices: {
              from: { input: 2.5, output: 3, cacheRead: null },
              to: { input: 5, output: 0, cacheRead: null },
            },
          },
          metadata: null,
        }),
      )
    })

    it('prices a first time on edit, and leaves the price alone on other edits', async () => {
      await makeAdmin()
      const created = await create()
      await call('PATCH', `/${created.id}`, { prices: { input: 1, output: 2 } })
      const renamed = await call('PATCH', `/${created.id}`, { name: 'Renamed' })
      expect(((await renamed.json()) as AdminOrgAgent).prices).toEqual({ input: 1, output: 2, cacheRead: null })
    })

    it('keeps the cost of a turn recorded before the price changed', async () => {
      await makeAdmin()
      const created = await create({ prices: { input: 2.5, output: 3 } })
      await harness.db.insert(inferenceUsage).values({
        id: 'old-turn',
        userId,
        provider: 'agent',
        model: created.id,
        promptTokens: 1000,
        completionTokens: 100,
        totalTokens: 1100,
        costNanoUsd: 2_800_000n,
      })
      await call('PATCH', `/${created.id}`, { prices: { input: 10, output: 10 } })
      const [old] = await harness.db.select().from(inferenceUsage).where(eq(inferenceUsage.id, 'old-turn'))
      expect(old.costNanoUsd).toBe(2_800_000n)
      await recordAgentUsage(harness.db, userId, created.id, {
        inputTokens: 1000,
        outputTokens: 100,
        totalTokens: 1100,
      })
      const fresh = await harness.db
        .select()
        .from(inferenceUsage)
        .where(and(eq(inferenceUsage.model, created.id), ne(inferenceUsage.id, 'old-turn')))
      expect(fresh.map(({ costNanoUsd }) => costNanoUsd)).toEqual([11_000_000n])
    })

    it('refuses incomplete prices and rates outside the range or precision of storage', async () => {
      await makeAdmin()
      const created = await create()
      const bad = [
        { input: -1, output: 1 },
        { input: 1, output: maxOrgModelPriceUsdPerMTok + 1 },
        { input: 0.0004, output: 1 },
        { input: 1, output: 2.0004 },
        { input: 1, output: 1, cacheRead: -1 },
        { input: 1, output: 1, cacheRead: maxOrgModelPriceUsdPerMTok + 1 },
        { input: 1, output: 1, cacheRead: 0.0004 },
        { input: 1 },
        { output: 1 },
        {},
      ]
      for (const prices of bad) {
        expect((await call('PATCH', `/${created.id}`, { prices })).status).toBe(422)
        expect(
          (await call('POST', '', { url: `${agent.url}/Helper`, category: 'sealed', grants: [], prices })).status,
        ).toBe(422)
      }
      expect(await priceRow(created.id)).toBeUndefined()
      expect(await harness.db.select().from(orgAgent)).toHaveLength(1)
    })
  })

  it('probes a new URL, and keeps the row when that probe fails', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent' })
    const other = startFakeAcpAgent()
    try {
      other.state.respond = () => 'close'
      const failed = await call('PATCH', `/${created.id}`, { url: `${other.url}/next`, name: 'Changed' })
      expect(failed.status).toBe(422)
      expect(await errorCode(failed)).toBe('ORG_AGENT_UNREACHABLE')
      const [kept] = await harness.db.select().from(orgAgent).where(eq(orgAgent.id, created.id))
      expect(kept).toMatchObject({ name: 'Agent', url: created.url })

      other.state.respond = (request, path) =>
        request.method === 'initialize' ? { result: fakeAcpInitializeResult(path) } : { result: { sessionId: 's' } }
      const moved = await call('PATCH', `/${created.id}`, { url: `${other.url}/next` })
      expect(moved.status).toBe(200)
      expect((await moved.json()) as AdminOrgAgent).toMatchObject({
        url: `${other.url}/next`,
        capabilities: { modes: [] },
      })
      const [event] = await events('org_agent.updated')
      expect(event.changes).toMatchObject({
        urlOrigin: { from: agent.url, to: other.url },
        capabilitiesProbedAt: { to: expect.any(String) },
      })
      expect(event.metadata).toEqual({ urlChanged: true })
    } finally {
      await other.stop()
    }
  })

  it('records a path-only URL change in metadata, with no origin change', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent', description: 'Old' })
    await call('PATCH', `/${created.id}`, { url: `${agent.url}/other-path`, description: 'New' })
    const [event] = await events('org_agent.updated')
    expect(event.changes).not.toHaveProperty('urlOrigin')
    expect(event.changes).toHaveProperty('capabilitiesProbedAt')
    expect(event.metadata).toEqual({ urlChanged: true, descriptionChanged: true })
  })

  it('saves a trailing-slash edit as a new URL', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent' })
    const response = await call('PATCH', `/${created.id}`, { url: `${created.url}/` })
    expect(response.status).toBe(200)
    expect(((await response.json()) as AdminOrgAgent).url).toBe(`${created.url}/`)
  })

  it('checks again, updating the probe time with one event', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent' })
    const response = await call('POST', `/${created.id}/probe`)
    expect(response.status).toBe(200)
    const checked = (await response.json()) as AdminOrgAgent
    expect(new Date(checked.capabilitiesProbedAt!).getTime()).toBeGreaterThanOrEqual(
      new Date(created.capabilitiesProbedAt!).getTime(),
    )
    const updates = await events('org_agent.updated')
    expect(updates).toHaveLength(1)
    expect(Object.keys(updates[0].changes ?? {})).toEqual(['capabilitiesProbedAt'])

    agent.state.respond = () => ({ frames: ['nope'] })
    expect((await call('POST', `/${created.id}/probe`)).status).toBe(422)
    const [kept] = await harness.db.select().from(orgAgent).where(eq(orgAgent.id, created.id))
    expect(kept.capabilitiesProbedAt?.toISOString()).toBe(checked.capabilitiesProbedAt!)
  })

  it('applies a grant delta: one added, one removed, one kept', async () => {
    await makeAdmin()
    await seedLocalGroup(harness.db, 'group-keep')
    await seedLocalGroup(harness.db, 'group-drop')
    await seedLocalGroup(harness.db, 'group-add')
    const created = await create({
      name: 'Agent',
      grants: [{ localGroupId: 'group-keep' }, { localGroupId: 'group-drop' }, { localGroupId: 'group-keep' }],
    })
    expect(created.grants.map((grant) => grant.target)).toEqual([
      { kind: 'local_group', groupId: 'group-drop', name: 'group-drop' },
      { kind: 'local_group', groupId: 'group-keep', name: 'group-keep' },
    ])
    const createdEvents = (await events('org_resource_grant.created')).length

    const response = await call('PATCH', `/${created.id}`, {
      addedGroups: [{ localGroupId: 'group-add' }, { localGroupId: 'group-keep' }],
      removedGroups: [{ localGroupId: 'group-drop' }],
    })
    expect(response.status).toBe(200)
    const updated = (await response.json()) as AdminOrgAgent
    expect(
      updated.grants.map((grant) => grant.target).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual([
      { kind: 'local_group', groupId: 'group-add', name: 'group-add' },
      { kind: 'local_group', groupId: 'group-keep', name: 'group-keep' },
    ])
    expect((await events('org_resource_grant.created')).length - createdEvents).toBe(1)
    const deleted = await events('org_resource_grant.deleted')
    expect(deleted).toMatchObject([
      { metadata: { resourceType: 'agent', resourceId: created.id, localGroupId: 'group-drop' } },
    ])
    expect(await events('org_agent.updated')).toEqual([])
  })

  it('checks only added SCIM and local targets', async () => {
    await makeAdmin()
    await seedScimConnection(harness.db, 'conn')
    await seedScimGroup(harness.db, 'conn', 'scim-kept')
    const created = await create({
      name: 'Agent',
      grants: [{ identityConnectionId: 'conn', scimGroupId: 'scim-kept' }],
    })
    expect(created.grants[0]).toMatchObject({
      target: { kind: 'scim_group', connectionId: 'conn', scimGroupId: 'scim-kept', displayName: 'scim-kept' },
    })
    const [grantEvent] = await events('org_resource_grant.created')
    expect(grantEvent).toMatchObject({ connectionId: 'conn', metadata: { scimGroupId: 'scim-kept' } })

    await harness.db.update(identityConnection).set({ status: 'scim_retired' }).where(eq(identityConnection.id, 'conn'))
    await seedScimGroup(harness.db, 'conn', 'scim-new')

    const kept = await call('PATCH', `/${created.id}`, {
      name: 'Renamed',
      addedGroups: [{ identityConnectionId: 'conn', scimGroupId: 'scim-kept' }],
    })
    expect(kept.status).toBe(200)

    const added = await call('PATCH', `/${created.id}`, {
      addedGroups: [{ identityConnectionId: 'conn', scimGroupId: 'scim-new' }],
    })
    expect(added.status).toBe(404)
    expect(await errorCode(added)).toBe('SCIM_GROUP_NOT_FOUND')

    const unknownLocal = await call('PATCH', `/${created.id}`, { addedGroups: [{ localGroupId: 'missing' }] })
    expect(unknownLocal.status).toBe(404)
    expect(await errorCode(unknownLocal)).toBe('GROUP_NOT_FOUND')
    expect(await harness.db.select().from(orgResourceGrant)).toHaveLength(1)
  })

  // PGlite runs these one after the other, so this shows `delete … returning` reporting a grant
  // once, not the row lock; agents-races.test.ts shows the lock on real Postgres.
  it('reports a grant two saves both drop exactly once', async () => {
    await makeAdmin()
    await seedLocalGroup(harness.db, 'group-a')
    await seedLocalGroup(harness.db, 'group-b')
    const created = await create({ name: 'Agent', grants: [{ localGroupId: 'group-a' }, { localGroupId: 'group-b' }] })
    const responses = await Promise.all([
      call('PATCH', `/${created.id}`, { removedGroups: [{ localGroupId: 'group-b' }] }),
      call('PATCH', `/${created.id}`, { removedGroups: [{ localGroupId: 'group-b' }] }),
    ])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(await events('org_resource_grant.deleted')).toHaveLength(1)
  })

  it('leaves a grant another admin added since this one opened the agent', async () => {
    await makeAdmin()
    await seedLocalGroup(harness.db, 'group-a')
    await seedLocalGroup(harness.db, 'group-b')
    await seedLocalGroup(harness.db, 'group-c')
    const created = await create({ name: 'Agent', grants: [{ localGroupId: 'group-a' }] })
    // Admin B grants group-b; admin A, whose editor still shows only group-a, adds group-c.
    await call('PATCH', `/${created.id}`, { addedGroups: [{ localGroupId: 'group-b' }] })
    const response = await call('PATCH', `/${created.id}`, { addedGroups: [{ localGroupId: 'group-c' }] })
    const updated = (await response.json()) as AdminOrgAgent
    expect(updated.grants.map((grant) => (grant.target.kind === 'local_group' ? grant.target.groupId : ''))).toEqual(
      expect.arrayContaining(['group-a', 'group-b', 'group-c']),
    )
    expect(await events('org_resource_grant.deleted')).toEqual([])
  })

  it('rolls the whole save back when a grant is refused', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent' })
    const patched = await call('PATCH', `/${created.id}`, {
      name: 'Renamed',
      addedGroups: [{ localGroupId: 'missing' }],
    })
    expect(patched.status).toBe(404)
    expect(await errorCode(patched)).toBe('GROUP_NOT_FOUND')
    expect((await harness.db.select().from(orgAgent).where(eq(orgAgent.id, created.id)))[0].name).toBe('Agent')
    expect(await events('org_agent.updated')).toEqual([])

    const posted = await call('POST', '', {
      name: 'Never',
      url: `${agent.url}/never`,
      category: 'sealed',
      grants: [{ localGroupId: 'missing' }],
    })
    expect(posted.status).toBe(404)
    expect(await harness.db.select().from(orgAgent)).toHaveLength(1)
    expect(await events('org_agent.created')).toHaveLength(1)
    expect(await events('org_resource_grant.created')).toEqual([])
  })

  it('removes softly: the grants stay, and the agent reads as gone', async () => {
    await makeAdmin()
    await seedLocalGroup(harness.db, 'group-a')
    const created = await create({ name: 'Agent', grants: [{ localGroupId: 'group-a' }] })
    expect((await call('DELETE', `/${created.id}`)).status).toBe(204)
    const [row] = await harness.db.select().from(orgAgent).where(eq(orgAgent.id, created.id))
    expect(row.deletedAt).not.toBeNull()
    expect(await harness.db.select().from(orgResourceGrant)).toHaveLength(1)
    expect(await events('org_agent.deleted')).toMatchObject([{ targetId: created.id, metadata: { name: 'Agent' } }])
    const gone = await call('GET', `/${created.id}`)
    expect(gone.status).toBe(404)
    expect(await errorCode(gone)).toBe('ORG_AGENT_NOT_FOUND')
    expect(((await (await call('GET', '')).json()) as { items: unknown[] }).items).toEqual([])
  })

  it('answers 404 to a change or a removal of a removed agent', async () => {
    await makeAdmin()
    const created = await create({ name: 'Agent' })
    expect((await call('DELETE', `/${created.id}`)).status).toBe(204)
    for (const [method, body] of [
      ['PATCH', { name: 'Renamed' }],
      ['DELETE', undefined],
    ] as const) {
      const response = await call(method, `/${created.id}`, body)
      expect(response.status).toBe(404)
      expect(await errorCode(response)).toBe('ORG_AGENT_NOT_FOUND')
    }
  })

  it('answers 404 for a deployment agent on every route', async () => {
    await makeAdmin()
    await harness.db.insert(orgAgent).values({
      id: 'haystack-agent',
      orgId,
      name: 'Pipeline',
      url: 'wss://pipeline.test',
      origin: 'deployment',
      deploymentKey: 'pipeline',
    })
    for (const [method, path, body] of [
      ['GET', '/haystack-agent'],
      ['PATCH', '/haystack-agent', { name: 'x' }],
      ['POST', '/haystack-agent/probe'],
      ['DELETE', '/haystack-agent'],
    ] as const) {
      const response = await call(method, path, body)
      expect(response.status).toBe(404)
    }
    expect(((await (await call('GET', '')).json()) as { items: unknown[] }).items).toEqual([])
  })

  it('refuses a plain or credentialed URL', async () => {
    await makeAdmin()
    for (const url of ['http://agent.example.test', 'wss://user:pw@agent.example.test', 'wss://agent.test/?x=1']) {
      const response = await call('POST', '', { url, category: 'sealed', grants: [] })
      expect(response.status).toBe(400)
      expect(await errorCode(response)).toBe('ORG_URL_INVALID')
    }
    expect(agent.requests).toEqual([])
  })

  it('refuses a member who is not an admin, and records the denial', async () => {
    const response = await call('GET', '')
    expect(response.status).toBe(403)
    const denials = await harness.db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'admin.access_denied'), like(auditEvent.actorId, userId)))
    expect(denials).toHaveLength(1)
  })
  describe('grant reads', () => {
    const seedMember = async () => {
      const memberId = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: memberId, name: 'Member', email: `${memberId}@example.com` })
      const [membership] = await harness.db
        .select({ id: orgMembership.id })
        .from(orgMembership)
        .where(eq(orgMembership.userId, memberId))
      return { memberId, membershipId: membership.id }
    }

    const seedAgents = async (grants: { local: string[]; scim: [string, string][] }) => {
      const created = await create({
        name: 'Granted',
        grants: [
          ...grants.local.map((localGroupId) => ({ localGroupId })),
          ...grants.scim.map(([identityConnectionId, scimGroupId]) => ({ identityConnectionId, scimGroupId })),
        ],
      })
      await harness.db.insert(orgAgent).values({
        id: 'haystack-agent',
        orgId,
        name: 'Pipeline',
        url: 'wss://pipeline.test',
        origin: 'deployment',
        deploymentKey: 'pipeline',
      })
      return created
    }

    it("lists a local group's live agents", async () => {
      await makeAdmin()
      await seedLocalGroup(harness.db, 'group-a')
      const granted = await seedAgents({ local: ['group-a'], scim: [] })
      const removed = await create({ name: 'Removed', grants: [{ localGroupId: 'group-a' }] })
      await call('DELETE', `/${removed.id}`)
      const off = await create({ name: 'Off', grants: [{ localGroupId: 'group-a' }] })
      await call('PATCH', `/${off.id}`, { enabled: false })

      const local = (await (await call('GET', '/grants?localGroupId=group-a')).json()) as {
        items: GroupOrgAgentGrant[]
      }
      expect(local.items).toEqual([{ grantId: expect.any(String), agent: { id: granted.id, name: 'Granted' } }])
      expect((await call('GET', '/grants')).status).toBe(422)
    })

    it("lists every SCIM group's usable agents on a connection in one read", async () => {
      await makeAdmin()
      await seedScimConnection(harness.db, 'conn')
      await seedScimConnection(harness.db, 'other')
      for (const [connection, group] of [
        ['conn', 'scim-a'],
        ['conn', 'scim-b'],
        ['other', 'scim-c'],
      ] as const) {
        await seedScimGroup(harness.db, connection, group)
      }
      const granted = await seedAgents({
        local: [],
        scim: [
          ['conn', 'scim-a'],
          ['conn', 'scim-b'],
          ['other', 'scim-c'],
        ],
      })
      const off = await create({ name: 'Off', grants: [{ identityConnectionId: 'conn', scimGroupId: 'scim-a' }] })
      await call('PATCH', `/${off.id}`, { enabled: false })

      const response = await call('GET', '/grants?identityConnectionId=conn')
      expect(response.status).toBe(200)
      const { items } = (await response.json()) as { items: ConnectionOrgAgentGrant[] }
      expect(items).toEqual([
        { grantId: expect.any(String), scimGroupId: 'scim-a', agent: { id: granted.id, name: 'Granted' } },
        { grantId: expect.any(String), scimGroupId: 'scim-b', agent: { id: granted.id, name: 'Granted' } },
      ])
    })

    it("lists a member's agents with where each comes from", async () => {
      await makeAdmin()
      const { memberId, membershipId } = await seedMember()
      await seedLocalGroup(harness.db, 'group-a', [membershipId])
      await seedScimConnection(harness.db, 'conn')
      await seedScimMembership(harness.db, 'conn', memberId, 'scim-a')
      const granted = await seedAgents({ local: ['group-a'], scim: [['conn', 'scim-a']] })

      const response = await call('GET', `/member-access/${memberId}`)
      expect(response.status).toBe(200)
      const { items } = (await response.json()) as { items: MemberOrgAgentAccess[] }
      expect(items).toEqual([
        {
          agent: { id: granted.id, name: 'Granted', origin: 'admin' },
          sources: expect.arrayContaining([
            { kind: 'local_group', groupId: 'group-a', name: 'group-a' },
            { kind: 'scim_group', connectionId: 'conn', scimGroupId: 'scim-a', displayName: 'scim-a' },
          ]),
        },
      ])
    })

    it('returns an empty open-access list for older clients', async () => {
      await makeAdmin()
      await seedLocalGroup(harness.db, 'group-a')
      await seedAgents({ local: ['group-a'], scim: [] })

      const response = await call('GET', '/open-access')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ items: [] })
    })

    it("leaves turned-off agents out of a member's access, as the lister does", async () => {
      await makeAdmin()
      const { memberId, membershipId } = await seedMember()
      await seedLocalGroup(harness.db, 'group-a', [membershipId])
      // A granted admin agent and a deployment agent, both turned off, beside one that stays on.
      await seedAgents({ local: ['group-a'], scim: [] })
      await harness.db.update(orgAgent).set({ enabled: false })
      const on = await create({ name: 'Still on', grants: [{ localGroupId: 'group-a' }] })
      const { items } = (await (await call('GET', `/member-access/${memberId}`)).json()) as {
        items: MemberOrgAgentAccess[]
      }
      expect(items.map((item) => item.agent.id)).toEqual([on.id])
    })

    it('gives a member without access no agents', async () => {
      await makeAdmin()
      const { memberId, membershipId } = await seedMember()
      await seedLocalGroup(harness.db, 'group-a', [membershipId])
      await seedAgents({ local: ['group-a'], scim: [] })
      await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.id, membershipId))
      const { items } = (await (await call('GET', `/member-access/${memberId}`)).json()) as {
        items: MemberOrgAgentAccess[]
      }
      expect(items).toEqual([])
    })
  })
})
