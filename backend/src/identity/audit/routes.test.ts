/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  apikey,
  auditEvent,
  identityConnection,
  localGroup,
  memberRoleGrant,
  orgAgent,
  orgMcpServer,
  orgMembership,
  orgModel,
  organization,
  orgProviderConnection,
  orgSkill,
  user,
  waitlist,
} from '@/db/schema'
import { createAdminApiKey, createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { adminDenialAuditBudget } from '../admin-macro'
import { getCurrentOrganizationId } from '../current-organization'
import { scimAuditEvent } from '../scim/actor'
import { auditActions, type AuditAction } from './events'
import { insertAuditEvent } from './write'

type AuditPage = {
  events: { id: string; action: string; orgId: string; actorLabel: string | null; targetLabel: string | null }[]
  nextCursor: string | null
}

describe('GET /v1/admin/audit-events', () => {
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

  const list = (query = '', headers = authHeaders(harness.bearerToken)) =>
    harness.app.handle(new Request(`http://localhost/v1/admin/audit-events${query}`, { headers }))

  const makeAdmin = async () => {
    const [membership] = await harness.db
      .select({ id: orgMembership.id })
      .from(orgMembership)
      .where(eq(orgMembership.userId, userId))
    await harness.db.insert(memberRoleGrant).values({
      id: crypto.randomUUID(),
      orgId: getCurrentOrganizationId(),
      membershipId: membership.id,
      role: 'admin',
      source: 'local',
    })
  }

  const seedEvents = async (count: number) => {
    for (let index = 0; index < count; index++) {
      await insertAuditEvent(harness.db, {
        action: 'local_group.created',
        outcome: 'success',
        actor: { type: 'user', id: userId },
        target: { type: 'local_group', id: `group-${index}` },
      })
    }
  }

  it('answers 401 without a session', async () => {
    expect((await list('', {})).status).toBe(401)
  })

  it('refuses a member who is not an admin, and records the denial', async () => {
    const res = await list()

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    const denials = await harness.db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'admin.access_denied'), eq(auditEvent.actorId, userId)))
    expect(denials).toMatchObject([{ outcome: 'denied', metadata: { method: 'GET', path: '/v1/admin/audit-events' } }])
  })

  const denialsBy = (actorId: string) =>
    harness.db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'admin.access_denied'), eq(auditEvent.actorId, actorId)))

  it("caps one caller's recorded denials, while every request still gets its 403", async () => {
    const statuses = []
    for (let attempt = 0; attempt <= adminDenialAuditBudget.max; attempt++) {
      statuses.push((await list()).status)
    }

    expect(statuses.every((status) => status === 403)).toBe(true)
    expect(await denialsBy(userId)).toHaveLength(adminDenialAuditBudget.max)
  })

  it('records no denial for an anonymous caller', async () => {
    await harness.db.update(user).set({ isAnonymous: true }).where(eq(user.id, userId))

    expect((await list()).status).toBe(403)
    expect(await denialsBy(userId)).toEqual([])
  })

  it("records a refused key's owner as the actor, and the key it came through", async () => {
    const { id, key } = await createAdminApiKey(harness, 'Deploy bot')

    expect((await list('', { 'x-api-key': key })).status).toBe(403)
    const denials = await denialsBy(userId)
    expect(denials).toMatchObject([{ actorType: 'user', requestId: expect.any(String), metadata: { apiKeyId: id } }])
    expect(JSON.stringify(denials)).not.toContain(key)
  })

  describe('through an API key', () => {
    const createGroup = async (name: string, headers: Record<string, string>) => {
      const res = await harness.app.handle(
        new Request('http://localhost/v1/admin/groups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ name }),
        }),
      )
      expect(res.status).toBe(200)
      const { id } = (await res.json()) as { id: string }
      const [event] = await harness.db
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.action, 'local_group.created'), eq(auditEvent.targetId, id)))
      return event
    }

    const getEvent = async (eventId: string) =>
      (await (
        await harness.app.handle(
          new Request(`http://localhost/v1/admin/audit-events/${eventId}`, {
            headers: authHeaders(harness.bearerToken),
          }),
        )
      ).json()) as { apiKeyLabel: string | null }

    beforeEach(makeAdmin)

    it("records the key's owner as the actor and the key in the metadata, and names the key", async () => {
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')

      const event = await createGroup('Ops', { 'x-api-key': key })

      expect(event).toMatchObject({ actorType: 'user', actorId: userId, metadata: { apiKeyId: id } })
      expect(event.requestId).not.toBeNull()
      expect(JSON.stringify(event)).not.toContain(key)
      expect(await getEvent(event.id)).toMatchObject({ apiKeyLabel: 'Deploy bot' })
    })

    it('records no key for a request signed in without one', async () => {
      const event = await createGroup('Ops', authHeaders(harness.bearerToken))

      expect(event).toMatchObject({ actorType: 'user', actorId: userId, metadata: { name: 'Ops' } })
      expect(event.metadata).not.toHaveProperty('apiKeyId')
      expect(await getEvent(event.id)).toMatchObject({ apiKeyLabel: null })
    })

    it("keeps one request's key out of a concurrent request's events", async () => {
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')

      const [keyed, signedIn] = await Promise.all([
        createGroup('Keyed', { 'x-api-key': key }),
        createGroup('Signed in', authHeaders(harness.bearerToken)),
      ])

      expect(keyed.metadata).toEqual({ name: 'Keyed', apiKeyId: id })
      expect(signedIn.metadata).toEqual({ name: 'Signed in' })
    })

    it('leaves a deleted key unnamed, its id still in the metadata', async () => {
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')
      const event = await createGroup('Ops', { 'x-api-key': key })
      await harness.db.delete(apikey).where(eq(apikey.id, id))

      expect(await getEvent(event.id)).toMatchObject({ apiKeyLabel: null })
      expect(event.metadata).toEqual({ name: 'Ops', apiKeyId: id })
    })

    it('finds an event by the name of the key it came through', async () => {
      const { key } = await createAdminApiKey(harness, 'Deploy bot')
      const event = await createGroup('Ops', { 'x-api-key': key })
      await createGroup('Finance', authHeaders(harness.bearerToken))

      const page = (await (await list('?q=deploy%20BOT&action=local_group.created')).json()) as AuditPage
      expect(page.events.map((found) => found.id)).toEqual([event.id])
    })
  })

  it('pages an admin through the current org’s events, newest first', async () => {
    await makeAdmin()
    await seedEvents(3)
    await harness.db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    await harness.db.insert(auditEvent).values({
      id: crypto.randomUUID(),
      orgId: 'other-org',
      action: 'local_group.created',
      outcome: 'success',
      actorType: 'system',
    })

    const first = (await (await list('?action=local_group.created&limit=2')).json()) as AuditPage
    expect(first.events.map((event) => event.orgId)).toEqual([getCurrentOrganizationId(), getCurrentOrganizationId()])
    expect(first.nextCursor).not.toBeNull()

    const second = (await (
      await list(`?action=local_group.created&limit=2&cursor=${first.nextCursor}`)
    ).json()) as AuditPage
    expect(second.events).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.events, ...second.events].map((event) => event.id)).size).toBe(3)
  })

  it("names each event's actor and target, and leaves a missing, non-member or other org's one unnamed", async () => {
    await makeAdmin()
    const orgId = getCurrentOrganizationId()
    await harness.db.update(user).set({ name: 'Ada Admin' }).where(eq(user.id, userId))
    await harness.db.insert(localGroup).values({ id: 'ops', orgId, name: 'Ops' })
    await harness.db
      .insert(identityConnection)
      .values({ id: 'okta', orgId, name: 'Okta', scimConnectionId: 'scim-okta' })
    await harness.db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    await harness.db.insert(localGroup).values({ id: 'theirs', orgId: 'other-org', name: 'Not yours' })
    const write = (actor: { type: 'user'; id: string }, target: { type: string; id: string }) =>
      insertAuditEvent(harness.db, { action: 'local_group.updated', outcome: 'success', actor, target })
    await write({ type: 'user', id: userId }, { type: 'local_group', id: 'ops' })
    // Through the SCIM event writer, so the actor id is the one real SCIM events carry.
    await insertAuditEvent(
      harness.db,
      scimAuditEvent('local_group.updated', {
        identityConnectionId: 'okta',
        credentialId: null,
        target: { type: 'identity_connection', id: 'okta' },
      }),
    )
    await write({ type: 'user', id: userId }, { type: 'local_group', id: 'gone' })
    await write({ type: 'user', id: userId }, { type: 'local_group', id: 'theirs' })
    const [outsider] = await harness.db
      .insert(user)
      .values({ id: 'outsider', name: 'Not a member', email: 'outsider@elsewhere.test', emailVerified: true })
      .returning()
    await write({ type: 'user', id: outsider.id }, { type: 'user', id: outsider.id })

    const page = (await (await list('?action=local_group.updated')).json()) as AuditPage
    // Written in the same millisecond, the events' order is not theirs to keep.
    const labels = page.events.map(({ actorLabel, targetLabel }) => `${actorLabel} → ${targetLabel}`).sort()
    expect(labels).toEqual(['Ada Admin → Ops', 'Ada Admin → null', 'Ada Admin → null', 'Okta → Okta', 'null → null'])
  })

  it('names org resource targets, a catalog switch by its catalog model, and finds them by name', async () => {
    await makeAdmin()
    const orgId = getCurrentOrganizationId()
    await harness.db
      .insert(orgProviderConnection)
      .values({ id: 'conn-1', orgId, provider: 'openai', name: 'Team OpenAI', url: 'https://api.openai.com/v1' })
    await harness.db.insert(orgMcpServer).values({ id: 'mcp-1', orgId, name: 'Docs MCP', url: 'https://mcp.test' })
    await harness.db.insert(orgModel).values([
      { id: 'model-1', orgId, providerConnectionId: 'conn-1', name: 'Team GPT', model: 'gpt-test' },
      { id: 'model-2', orgId, origin: 'deployment', catalogModel: 'opus-5-5', enabled: false },
    ])
    await harness.db.insert(orgSkill).values({ id: 'skill-1', orgId, name: 'summarize', instruction: 'Summarize.' })
    await harness.db.insert(orgAgent).values({ id: 'agent-1', orgId, name: 'Coder', url: 'wss://agent.test' })
    const targets = [
      ['org_connection.updated', 'org_connection', 'conn-1'],
      ['org_mcp_server.updated', 'org_mcp_server', 'mcp-1'],
      ['org_model.updated', 'org_model', 'model-1'],
      ['org_model.updated', 'org_model', 'model-2'],
      ['org_skill.updated', 'org_skill', 'skill-1'],
      ['org_agent.updated', 'org_agent', 'agent-1'],
    ] as const
    for (const [action, type, id] of targets) {
      await insertAuditEvent(harness.db, {
        action,
        outcome: 'success',
        actor: { type: 'user', id: userId },
        target: { type, id },
      })
    }

    const labelsOf = async (query: string) => {
      const page = (await (await list(query)).json()) as AuditPage
      return page.events
        .filter((event) => event.action.startsWith('org_'))
        .map((event) => event.targetLabel)
        .sort()
    }
    expect(await labelsOf('')).toEqual(['Coder', 'Docs MCP', 'Team GPT', 'Team OpenAI', 'opus-5-5', 'summarize'])
    expect(await labelsOf('?q=team')).toEqual(['Team GPT', 'Team OpenAI'])
    expect(await labelsOf('?q=opus')).toEqual(['opus-5-5'])
  })

  describe('q', () => {
    const write = (action: AuditAction, actor: { type: 'user'; id: string }, target: { type: string; id: string }) =>
      insertAuditEvent(harness.db, { action, outcome: 'success', actor, target })
    const seededActions: string[] = ['local_group.updated', 'local_group.created', 'connection.updated']
    // Only the events seeded here: signing the harness in records its own.
    const search = async (query: string) => {
      const page = (await (await list(query)).json()) as AuditPage
      return page.events
        .filter((event) => seededActions.includes(event.action))
        .map(({ action, actorLabel, targetLabel }) => `${action}: ${actorLabel} → ${targetLabel}`)
        .sort()
    }

    beforeEach(async () => {
      await makeAdmin()
      const orgId = getCurrentOrganizationId()
      await harness.db.update(user).set({ name: 'Ada Admin' }).where(eq(user.id, userId))
      await harness.db.insert(localGroup).values([
        { id: 'ops', orgId, name: 'Ops' },
        { id: 'pct', orgId, name: '100% Club' },
      ])
      await harness.db
        .insert(identityConnection)
        .values({ id: 'okta', orgId, name: 'Okta Prod', scimConnectionId: 'scim-okta' })
      const [outsider] = await harness.db
        .insert(user)
        .values({ id: 'outsider', name: 'Ada Outsider', email: 'outsider@elsewhere.test', emailVerified: true })
        .returning()
      await write('local_group.updated', { type: 'user', id: userId }, { type: 'local_group', id: 'ops' })
      await write('local_group.created', { type: 'user', id: userId }, { type: 'local_group', id: 'pct' })
      await write('connection.updated', { type: 'user', id: userId }, { type: 'identity_connection', id: 'okta' })
      await write('local_group.updated', { type: 'user', id: outsider.id }, { type: 'user', id: outsider.id })
    })

    it("matches the actor's name or email, case-insensitively, and only a member's", async () => {
      expect(await search('?q=ada%20ADMIN')).toEqual([
        'connection.updated: Ada Admin → Okta Prod',
        'local_group.created: Ada Admin → 100% Club',
        'local_group.updated: Ada Admin → Ops',
      ])
      expect(await search(`?q=${encodeURIComponent(harness.email.toUpperCase())}`)).toHaveLength(3)
      expect(await search('?q=outsider')).toEqual([])
    })

    it("matches a connection's name as the target", async () => {
      expect(await search('?q=okta')).toEqual(['connection.updated: Ada Admin → Okta Prod'])
    })

    it('matches % and _ literally', async () => {
      expect(await search(`?q=${encodeURIComponent('%')}`)).toEqual(['local_group.created: Ada Admin → 100% Club'])
      expect(await search(`?q=${encodeURIComponent('O_s')}`)).toEqual([])
    })

    it("labels a waitlist request's event by its email, and a search for the email finds it", async () => {
      await harness.db.insert(waitlist).values({ id: 'wl-1', email: 'asks@queue.test', status: 'approved' })
      await write('waitlist.approved', { type: 'user', id: userId }, { type: 'waitlist_request', id: 'wl-1' })

      const page = (await (await list('?q=QUEUE.test')).json()) as AuditPage

      expect(page.events.map(({ action, targetLabel }) => ({ action, targetLabel }))).toEqual([
        { action: 'waitlist.approved', targetLabel: 'asks@queue.test' },
      ])
    })

    it('finds the actions the client matched by name, as well as the labels, and the action filter narrows them', async () => {
      expect(await search('?q=signed&qActions=local_group.created')).toEqual([
        'local_group.created: Ada Admin → 100% Club',
      ])
      // Every event with the action, the non-member's unnamed one too.
      expect(await search('?q=okta&qActions=local_group.created,local_group.updated')).toEqual([
        'connection.updated: Ada Admin → Okta Prod',
        'local_group.created: Ada Admin → 100% Club',
        'local_group.updated: Ada Admin → Ops',
        'local_group.updated: null → null',
      ])
      expect(await search('?q=okta&qActions=local_group.created&action=local_group.updated')).toEqual([])
      expect(await search('?q=okta&qActions=connection.updated&action=connection.updated')).toEqual([
        'connection.updated: Ada Admin → Okta Prod',
      ])
    })

    it('ignores an action it does not record, and refuses more codes than it records', async () => {
      expect(await search('?q=okta&qActions=local_group.created,future.action')).toEqual([
        'connection.updated: Ada Admin → Okta Prod',
        'local_group.created: Ada Admin → 100% Club',
      ])
      expect(await search('?q=okta&qActions=future.action')).toEqual(['connection.updated: Ada Admin → Okta Prod'])
      const tooMany = Array.from({ length: auditActions.length + 1 }, () => 'local_group.created').join(',')
      expect((await list(`?q=okta&qActions=${tooMany}`)).status).toBe(422)
    })

    it('narrows the other filters, and pages', async () => {
      expect(await search('?q=ada&action=local_group.updated')).toEqual(['local_group.updated: Ada Admin → Ops'])

      const all = (await (await list('?q=ada')).json()) as AuditPage
      const first = (await (await list('?q=ada&limit=2')).json()) as AuditPage
      const rest = (await (await list(`?q=ada&cursor=${first.nextCursor}`)).json()) as AuditPage
      expect(first.events).toHaveLength(2)
      expect([...first.events, ...rest.events].map((event) => event.id)).toEqual(all.events.map((event) => event.id))
    })
  })

  it('rejects a page larger than the maximum and a malformed cursor', async () => {
    await makeAdmin()
    expect((await list('?limit=101')).status).toBe(422)
    expect((await list('?cursor=not-a-cursor')).status).toBe(400)
  })
})

describe('GET /v1/admin/audit-events/:eventId', () => {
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

  const get = (eventId: string, headers = authHeaders(harness.bearerToken)) =>
    harness.app.handle(new Request(`http://localhost/v1/admin/audit-events/${eventId}`, { headers }))

  const makeAdmin = async () => {
    const [membership] = await harness.db
      .select({ id: orgMembership.id })
      .from(orgMembership)
      .where(eq(orgMembership.userId, userId))
    await harness.db.insert(memberRoleGrant).values({
      id: crypto.randomUUID(),
      orgId: getCurrentOrganizationId(),
      membershipId: membership.id,
      role: 'admin',
      source: 'local',
    })
  }

  it('refuses a member who is not an admin', async () => {
    const res = await get('any-event')

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ code: 'ADMIN_REQUIRED' })
  })

  it("returns one of the org's events, its actor and target named as the list names them", async () => {
    await makeAdmin()
    const orgId = getCurrentOrganizationId()
    await harness.db.update(user).set({ name: 'Ada Admin' }).where(eq(user.id, userId))
    await harness.db.insert(localGroup).values({ id: 'ops', orgId, name: 'Ops' })
    await insertAuditEvent(harness.db, {
      action: 'local_group.updated',
      outcome: 'success',
      actor: { type: 'user', id: userId },
      target: { type: 'local_group', id: 'ops' },
      changes: { name: { from: 'Opps', to: 'Ops' } },
    })
    const [{ id }] = await harness.db
      .select({ id: auditEvent.id })
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'local_group.updated'), eq(auditEvent.targetId, 'ops')))

    const res = await get(id)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      id,
      orgId,
      action: 'local_group.updated',
      actorId: userId,
      actorLabel: 'Ada Admin',
      targetType: 'local_group',
      targetId: 'ops',
      targetLabel: 'Ops',
      changes: { name: { from: 'Opps', to: 'Ops' } },
    })
  })

  it("answers 404 for another org's event and for an unknown id", async () => {
    await makeAdmin()
    await harness.db.insert(organization).values({ id: 'other-org', name: 'Other', slug: 'other-org' })
    const theirs = crypto.randomUUID()
    await harness.db.insert(auditEvent).values({
      id: theirs,
      orgId: 'other-org',
      action: 'local_group.created',
      outcome: 'success',
      actorType: 'system',
    })

    for (const eventId of [theirs, 'no-such-event']) {
      const res = await get(eventId)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ code: 'AUDIT_EVENT_NOT_FOUND' })
    }
  })
})
