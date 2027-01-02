/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { auditEvent, orgAgent, orgModel, orgProviderConnection, orgSecret, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { createTestDb } from '@/test-utils/db'
import { deploymentDefaultUrls, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { createTestSettings } from '@/test-utils/settings'
import { readOrgSecretForUrlOrConflict } from './resource-secrets'
import { importDeploymentProviders } from './deployment-import'
import { createDeploymentConnectionReader } from './deployment-connections'
import { createPostgresTestDb, holdInTransaction, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import type { DnsLookup } from '@/utils/url-validation'
import { orgProviderDefaultUrls } from '@shared/org-connections'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  createOrgProviderConnection,
  deleteOrgProviderConnection,
  getOrgProviderConnection,
  listOrgProviderConnections,
  listRemovedOrgConnections,
  testOrgProviderConnection,
  updateOrgProviderConnection,
} from './connections'

const key = 'sk-test-connection-0123'
const otherKey = 'sk-test-replaced-wxyz'
const actorId = 'admin-1'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const deps = { dnsLookup: publicDns }

/** What a call threw, or null. */
const thrown = async (call: () => Promise<unknown>) => {
  try {
    await call()
    return null
  } catch (error) {
    return error
  }
}

describe('org provider connections', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    const now = new Date()
    await db.insert(user).values({
      id: actorId,
      name: 'Admin',
      email: 'admin@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
  })

  afterEach(async () => {
    await cleanup()
  })

  // Rows can share a millisecond, so assertions over several events don't rely on their order.
  const events = (id: string) => db.select().from(auditEvent).where(eq(auditEvent.targetId, id))
  const eventOf = async (id: string, action: string, outcome = 'success') =>
    (await events(id)).find((event) => event.action === action && event.outcome === outcome)

  const createOpenAi = () =>
    createOrgProviderConnection(db, { provider: 'openai', name: 'OpenAI', apiKey: key, actorId }, deps)

  const createCustom = (apiKey?: string) =>
    createOrgProviderConnection(
      db,
      { provider: 'custom', name: 'Local', url: 'https://models.example.com/v1/', apiKey, actorId },
      deps,
    )

  it('creates a connection on the provider URL, and shows only the last 4 of its key', async () => {
    const created = await createOpenAi()
    expect(created).toMatchObject({
      provider: 'openai',
      name: 'OpenAI',
      url: orgProviderDefaultUrls.openai,
      origin: 'admin',
      enabled: true,
      credential: { set: true, last4: '0123' },
    })
    expect(JSON.stringify(await listOrgProviderConnections(db))).not.toContain(key)
    const [secret] = await db.select().from(orgSecret)
    expect(secret).toMatchObject({ value: key, boundUrl: orgProviderDefaultUrls.openai })
    expect(await events(created.id)).toMatchObject([
      {
        action: 'org_connection.created',
        outcome: 'success',
        actorId,
        metadata: { name: 'OpenAI', provider: 'openai', credential: 'set' },
      },
    ])
  })

  describe('Haystack workspaces', () => {
    const workspaceUrl = 'https://example.test/api/v1/workspaces/docs'
    const input = { provider: 'haystack', name: 'Docs', actorId, url: workspaceUrl }

    it('binds an optional workspace key to the selected URL', async () => {
      const { id, credential, stops } = await createOrgProviderConnection(db, input, deps)
      expect(credential).toEqual({ set: false })
      expect(stops).toEqual({ features: [], models: [], agents: [] })
      await updateOrgProviderConnection(db, { id, actorId, apiKey: key }, deps)
      const url = 'https://example.test/other'
      expect(await thrown(() => updateOrgProviderConnection(db, { id, actorId, url }, deps))).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
      expect(await updateOrgProviderConnection(db, { id, actorId, url, apiKey: null }, deps)).toMatchObject({
        url,
        credential: { set: false },
      })
    })

    it('refuses a private host, a missing URL, and a URL with credentials or a query', async () => {
      const privateDns: DnsLookup = async () => [{ address: '10.0.0.1', family: 4 }]
      expect(await thrown(() => createOrgProviderConnection(db, input, { dnsLookup: privateDns }))).toMatchObject({
        statusCode: 400,
        body: { code: 'ORG_URL_BLOCKED' },
      })
      expect(await thrown(() => createOrgProviderConnection(db, { ...input, url: undefined }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      for (const url of ['https://user:pass@example.test/ws', `${workspaceUrl}?token=x`, 'http://example.test/ws']) {
        expect(await thrown(() => createOrgProviderConnection(db, { ...input, url }, deps))).toBeInstanceOf(Error)
      }
      expect(await db.select().from(orgProviderConnection)).toEqual([])
    })

    it('keeps the strict URL rules on an update, since its pipeline calls go through the strict guard', async () => {
      const { id } = await createOrgProviderConnection(db, input, deps)
      expect(
        await thrown(() => updateOrgProviderConnection(db, { id, actorId, url: 'http://10.0.0.7:8080' }, deps)),
      ).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_INVALID' } })
      const privateDns: DnsLookup = async () => [{ address: '10.0.0.7', family: 4 }]
      const url = 'https://pipelines.example.com'
      expect(
        await thrown(() => updateOrgProviderConnection(db, { id, actorId, url }, { dnsLookup: privateDns })),
      ).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_BLOCKED' } })
    })

    it('lists the live admin agents on the workspace as what stops', async () => {
      const { id } = await createOrgProviderConnection(db, input, deps)
      const config = { pipelineName: 'p', pipelineId: 'u', supportedContent: { text: true, files: false } }
      const orgId = getCurrentOrganizationId()
      await db.insert(orgAgent).values([
        { id: 'b', orgId, name: 'Beta', providerConnectionId: id, config },
        { id: 'a', orgId, name: 'Alpha', providerConnectionId: id, config },
        { id: 'gone', orgId, name: 'Gone', providerConnectionId: id, config, deletedAt: new Date() },
      ])
      expect((await getOrgProviderConnection(db, id)).stops).toEqual({
        features: [],
        models: [],
        agents: ['Alpha', 'Beta'],
      })
    })

    it('never offers or restores a removed deployment Haystack row', async () => {
      const id = crypto.randomUUID()
      await db.insert(orgProviderConnection).values({
        id,
        orgId: getCurrentOrganizationId(),
        provider: 'haystack',
        name: 'Old',
        url: 'https://haystack.example.com/',
        origin: 'deployment',
        deletedAt: new Date(),
      })
      expect(await listRemovedOrgConnections(db)).toEqual([])
      expect(await thrown(() => createOrgProviderConnection(db, { ...input, restoreId: id }, deps))).toMatchObject({
        statusCode: 404,
        body: { code: 'ORG_CONNECTION_NOT_FOUND' },
      })
    })

    it('tests a draft at /pipelines, with a bearer key or none', async () => {
      const seen: { url: string; authorization: string | null }[] = []
      const fetchFn = (async (request: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({ url: String(request), authorization: new Headers(init?.headers).get('authorization') })
        return Response.json({ data: [] })
      }) as typeof fetch
      const upstream = { fetchFn, dnsLookup: publicDns }
      const draft = { provider: 'haystack' as const, url: workspaceUrl }
      expect(await testOrgProviderConnection(db, { ...draft, apiKey: key }, upstream)).toEqual({ ok: true })
      expect(await testOrgProviderConnection(db, draft, upstream)).toEqual({ ok: true })
      expect(seen).toEqual([
        { url: 'https://1.2.3.4/api/v1/workspaces/docs/pipelines', authorization: `Bearer ${key}` },
        { url: 'https://1.2.3.4/api/v1/workspaces/docs/pipelines', authorization: null },
      ])
    })
  })

  it('keeps a custom URL as entered, trailing slash included, and takes no key', async () => {
    const created = await createCustom()
    expect(created).toMatchObject({ url: 'https://models.example.com/v1/', credential: { set: false } })
    expect(await events(created.id)).toMatchObject([{ metadata: { credential: 'unset' } }])
  })

  it('refuses a provider admins cannot create, a URL on a fixed provider, and a custom connection with no URL', async () => {
    for (const input of [
      { provider: 'tinfoil', name: 'T', apiKey: key },
      { provider: 'haystack', name: 'H', apiKey: key },
      { provider: 'openai', name: 'O', url: 'https://proxy.example.com/v1', apiKey: key },
      { provider: 'custom', name: 'C' },
    ]) {
      expect(await thrown(() => createOrgProviderConnection(db, { ...input, actorId }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
    }
    expect(await db.select().from(orgProviderConnection)).toEqual([])
  })

  it('needs a key for every provider but custom', async () => {
    expect(
      await thrown(() => createOrgProviderConnection(db, { provider: 'anthropic', name: 'A', actorId }, deps)),
    ).toMatchObject({ statusCode: 422, body: { code: 'ORG_SECRET_REQUIRED' } })
  })

  it('refuses a custom URL that resolves to loopback or the metadata address', async () => {
    for (const address of ['127.0.0.1', '169.254.169.254']) {
      const dnsLookup: DnsLookup = async () => [{ address, family: 4 }]
      const error = await thrown(() =>
        createOrgProviderConnection(
          db,
          { provider: 'custom', name: 'C', url: 'https://intranet.example.com/v1', actorId },
          { dnsLookup },
        ),
      )
      expect(error).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_BLOCKED' } })
    }
  })

  it('refuses plain http to a public host', async () => {
    const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
    const error = await thrown(() =>
      createOrgProviderConnection(
        db,
        { provider: 'custom', name: 'C', url: 'http://models.example.com/v1', actorId },
        { dnsLookup: publicDns },
      ),
    )
    expect(error).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_BLOCKED' } })
  })

  it('accepts a model server on a private network over plain http, and binds its key to that URL', async () => {
    const privateDns: DnsLookup = async () => [{ address: '192.168.1.10', family: 4 }]
    const created = await createOrgProviderConnection(
      db,
      {
        provider: 'custom',
        name: 'Ollama',
        url: 'http://llm.internal:11434/v1',
        apiKey: 'sk-test-0123456789ab',
        actorId,
      },
      { dnsLookup: privateDns },
    )
    expect(created.url).toBe('http://llm.internal:11434/v1')
    expect(await db.select({ boundUrl: orgSecret.boundUrl }).from(orgSecret)).toEqual([
      { boundUrl: 'http://llm.internal:11434/v1' },
    ])
  })

  it('refuses a key that is too short or holds a space, without quoting it', async () => {
    for (const apiKey of ['sk-test', 'sk-test with-space']) {
      const error = await thrown(() =>
        createOrgProviderConnection(db, { provider: 'openai', name: 'O', apiKey, actorId }, deps),
      )
      expect(error).toMatchObject({ statusCode: 422, body: { code: 'ORG_SECRET_INVALID' } })
      expect(JSON.stringify(error)).not.toContain(apiKey)
    }
    expect(await db.select().from(orgProviderConnection)).toEqual([])
  })

  it('renames, toggles and replaces the key, recording what changed but never the key', async () => {
    const { id } = await createOpenAi()
    await updateOrgProviderConnection(db, { id, name: 'OpenAI prod', enabled: false, actorId }, deps)
    const replaced = await updateOrgProviderConnection(db, { id, apiKey: otherKey, actorId }, deps)
    expect(replaced).toMatchObject({ name: 'OpenAI prod', enabled: false, credential: { set: true, last4: 'wxyz' } })
    expect(await db.select({ value: orgSecret.value }).from(orgSecret)).toEqual([{ value: otherKey }])

    const updates = (await events(id)).filter((event) => event.action === 'org_connection.updated')
    expect(updates.map((event) => event.changes)).toHaveLength(2)
    expect(updates.map((event) => event.changes)).toEqual(
      expect.arrayContaining([
        { name: { from: 'OpenAI', to: 'OpenAI prod' }, enabled: { from: true, to: false } },
        { credential: { from: 'set', to: 'set' } },
      ]),
    )
    const logged = JSON.stringify(await events(id))
    expect(logged).not.toContain(key)
    expect(logged).not.toContain(otherKey)
    expect(logged).not.toContain('wxyz')
  })

  it('turning a connection off turns off its live models only, and turning it on leaves them off', async () => {
    const { id } = await createOpenAi()
    const other = await createOrgProviderConnection(
      db,
      { provider: 'anthropic', name: 'Anthropic', apiKey: key, actorId },
      deps,
    )
    const orgId = getCurrentOrganizationId()
    const past = new Date('2020-01-01')
    await db.insert(orgModel).values([
      { id: 'on-1', orgId, providerConnectionId: id, name: 'On 1', model: 'm1', updatedAt: past },
      {
        id: 'on-2',
        orgId,
        providerConnectionId: id,
        origin: 'deployment',
        catalogModel: 'cat-2',
        name: 'On 2',
        model: 'm2',
        updatedAt: past,
      },
      { id: 'was-off', orgId, providerConnectionId: id, name: 'Off', model: 'm3', enabled: false, updatedAt: past },
      { id: 'gone', orgId, providerConnectionId: id, name: 'Gone', model: 'm4', deletedAt: past, updatedAt: past },
      { id: 'elsewhere', orgId, providerConnectionId: other.id, name: 'Else', model: 'm5', updatedAt: past },
    ])
    const state = async () =>
      Object.fromEntries(
        (await db.select().from(orgModel)).map((row) => [
          row.id,
          { enabled: row.enabled, moved: row.updatedAt > past },
        ]),
      )

    await updateOrgProviderConnection(db, { id, enabled: false, actorId }, deps)
    expect(await state()).toEqual({
      'on-1': { enabled: false, moved: true },
      'on-2': { enabled: false, moved: true },
      'was-off': { enabled: false, moved: false },
      gone: { enabled: true, moved: false },
      elsewhere: { enabled: true, moved: false },
    })
    const audited = await db.select().from(auditEvent).where(eq(auditEvent.action, 'org_model.updated'))
    expect(audited.map((event) => event.targetId).sort()).toEqual(['on-1', 'on-2'])
    expect(audited[0].changes).toEqual({ enabled: { from: true, to: false } })

    await updateOrgProviderConnection(db, { id, enabled: true, actorId }, deps)
    expect((await state())['on-1']).toEqual({ enabled: false, moved: true })
    expect((await state())['on-2']).toEqual({ enabled: false, moved: true })
  })

  it('writes nothing for a change that changes nothing', async () => {
    const { id } = await createOpenAi()
    await updateOrgProviderConnection(db, { id, name: 'OpenAI', enabled: true, actorId }, deps)
    expect((await events(id)).map((event) => event.action)).toEqual(['org_connection.created'])
  })

  it('refuses a new key typed against a URL another admin has since changed', async () => {
    const { id } = await createCustom(key)
    await updateOrgProviderConnection(
      db,
      { id, url: 'https://other.example.com/v1', apiKey: 'sk-test-second-admin-0000', actorId },
      deps,
    )
    const error = await thrown(() =>
      updateOrgProviderConnection(
        db,
        { id, expectedUrl: 'https://models.example.com/v1', apiKey: 'sk-test-first-admin-0000', actorId },
        deps,
      ),
    )
    expect(error).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    expect(await eventOf(id, 'org_connection.updated', 'denied')).toMatchObject({ reason: 'ORG_SECRET_URL_CHANGED' })
  })

  it('refuses a URL change without a new key with a 409, and records the refusal', async () => {
    const { id } = await createCustom(key)
    const error = await thrown(() =>
      updateOrgProviderConnection(db, { id, url: 'https://other.example.com/v1', actorId }, deps),
    )
    expect(error).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    expect((await getOrgProviderConnection(db, id)).url).toBe('https://models.example.com/v1/')
    expect(await events(id)).toHaveLength(2)
    expect(await eventOf(id, 'org_connection.updated', 'denied')).toMatchObject({ reason: 'ORG_SECRET_URL_CHANGED' })

    // The same URL without its trailing slash is the same endpoint: nothing to refuse, nothing to write.
    await updateOrgProviderConnection(db, { id, url: 'https://models.example.com/v1', actorId }, deps)
    expect(await events(id)).toHaveLength(2)
  })

  it('moves a custom key with its URL when a new key comes with it', async () => {
    const { id } = await createCustom(key)
    await updateOrgProviderConnection(db, { id, url: 'https://other.example.com/v1', apiKey: otherKey, actorId }, deps)
    expect(await db.select({ boundUrl: orgSecret.boundUrl }).from(orgSecret)).toEqual([
      { boundUrl: 'https://other.example.com/v1' },
    ])
  })

  it('clears a custom key, with a URL change and no 409', async () => {
    const { id } = await createCustom(key)
    const cleared = await updateOrgProviderConnection(
      db,
      { id, url: 'https://keyless.example.com/v1', apiKey: null, actorId },
      deps,
    )
    expect(cleared).toMatchObject({ url: 'https://keyless.example.com/v1', credential: { set: false } })
    expect(await db.select().from(orgSecret)).toEqual([])
    expect((await eventOf(id, 'org_connection.updated'))?.changes).toEqual({
      url: { from: 'https://models.example.com/v1/', to: 'https://keyless.example.com/v1' },
      credential: { from: 'set', to: 'unset' },
    })
  })

  it("refuses clearing a fixed provider's key, or changing its URL", async () => {
    const { id } = await createOpenAi()
    // A malformed URL or one on a private host is the same 422: the provider is refused before any parse or DNS.
    for (const change of [{ apiKey: null }, { url: 'https://proxy.example.com/v1' }, { url: 'not a url' }]) {
      expect(await thrown(() => updateOrgProviderConnection(db, { id, ...change, actorId }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
    }
    expect(await db.select().from(orgSecret)).toHaveLength(1)
  })

  it('soft-deletes a connection and hard-deletes its key', async () => {
    const { id } = await createOpenAi()
    await deleteOrgProviderConnection(db, { id, actorId })
    const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.id, id))
    expect(row.deletedAt).not.toBeNull()
    expect(row.secretId).toBeNull()
    expect(await db.select().from(orgSecret)).toEqual([])
    expect(await listOrgProviderConnections(db)).toEqual([])
    expect(await eventOf(id, 'org_connection.deleted')).toMatchObject({ metadata: { name: 'OpenAI' } })
    expect(await thrown(() => updateOrgProviderConnection(db, { id, name: 'Back', actorId }, deps))).toMatchObject({
      statusCode: 404,
      body: { code: 'ORG_CONNECTION_NOT_FOUND' },
    })
  })

  describe('testOrgProviderConnection', () => {
    const recordingFetch = () => {
      const seen: { url: string; authorization: string | null; host: string | null }[] = []
      const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        seen.push({ url: String(input), authorization: headers.get('authorization'), host: headers.get('host') })
        return Response.json({ data: [] })
      }) as typeof fetch
      return { seen, fetchFn }
    }

    it('sends the stored key to the stored URL only', async () => {
      const { id } = await createCustom(key)
      const { seen, fetchFn } = recordingFetch()
      const upstream = { fetchFn, dnsLookup: publicDns }
      expect(await testOrgProviderConnection(db, { provider: 'custom', connectionId: id }, upstream)).toEqual({
        ok: true,
      })
      expect(seen).toEqual([
        { url: 'https://1.2.3.4/v1/models', authorization: `Bearer ${key}`, host: 'models.example.com' },
      ])

      const error = await thrown(() =>
        testOrgProviderConnection(
          db,
          { provider: 'custom', connectionId: id, url: 'https://attacker.example.com/v1' },
          upstream,
        ),
      )
      expect(error).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
      expect(seen).toHaveLength(1)
      expect((await events(id)).map((event) => event.action)).toEqual(['org_connection.created'])
    })

    it('answers 409 when the stored key was rebound to another URL meanwhile', async () => {
      const { id } = await createCustom(key)
      await db.update(orgSecret).set({ boundUrl: 'https://elsewhere.example.com/v1/' })
      const upstream = {
        fetchFn: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
        dnsLookup: publicDns,
      }
      expect(
        await thrown(() => testOrgProviderConnection(db, { provider: 'custom', connectionId: id }, upstream)),
      ).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
    })

    it('answers 409 for a key that no longer exists', async () => {
      expect(
        await thrown(() => readOrgSecretForUrlOrConflict(db, 'missing-secret', 'https://x.example.com/')),
      ).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
    })

    it('sends a typed key to the typed URL', async () => {
      const { id } = await createCustom(key)
      const { seen, fetchFn } = recordingFetch()
      await testOrgProviderConnection(
        db,
        { provider: 'custom', connectionId: id, url: 'https://other.example.com/v1', apiKey: otherKey },
        { fetchFn, dnsLookup: publicDns },
      )
      expect(seen).toEqual([
        { url: 'https://1.2.3.4/v1/models', authorization: `Bearer ${otherKey}`, host: 'other.example.com' },
      ])
    })
  })

  describe('a private-network model server', () => {
    const privateDns: DnsLookup = async () => [{ address: '192.168.1.10', family: 4 }]
    const ollamaUrl = 'http://llm.internal:11434/v1'
    const createOllama = () =>
      createOrgProviderConnection(
        db,
        { provider: 'custom', name: 'Ollama', url: ollamaUrl, apiKey: key, actorId },
        { dnsLookup: privateDns },
      )
    const dialled = () => {
      const seen: string[] = []
      const fetchFn = (async (input: Parameters<typeof fetch>[0]) => {
        seen.push(String(input))
        return Response.json({ data: [] })
      }) as typeof fetch
      return { seen, upstream: { fetchFn, dnsLookup: privateDns } }
    }

    it('is tested at its saved URL, which is allowed without any other step', async () => {
      const { id } = await createOllama()
      const { seen, upstream } = dialled()
      expect(await testOrgProviderConnection(db, { provider: 'custom', connectionId: id }, upstream)).toEqual({
        ok: true,
      })
      expect(
        await testOrgProviderConnection(db, { provider: 'custom', connectionId: id, url: ollamaUrl }, upstream),
      ).toEqual({ ok: true })
      expect(seen).toEqual(['http://192.168.1.10:11434/v1/models', 'http://192.168.1.10:11434/v1/models'])
    })

    it('tests a replacement key against the unchanged saved URL', async () => {
      const { id } = await createOllama()
      const { seen, upstream } = dialled()
      expect(
        await testOrgProviderConnection(
          db,
          { provider: 'custom', connectionId: id, url: ollamaUrl, apiKey: otherKey },
          upstream,
        ),
      ).toEqual({ ok: true })
      expect(seen).toEqual(['http://192.168.1.10:11434/v1/models'])
    })

    it('never lends its saved URL to a typed-key test of another provider', async () => {
      const { id } = await createOllama()
      const { seen, upstream } = dialled()
      const input = { provider: 'haystack', connectionId: id, url: ollamaUrl, apiKey: otherKey }
      expect(await thrown(() => testOrgProviderConnection(db, input, upstream))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      expect(seen).toEqual([])
    })

    it('can be tested before it is saved', async () => {
      const { seen, upstream } = dialled()
      expect(
        await testOrgProviderConnection(db, { provider: 'custom', url: ollamaUrl, apiKey: key }, upstream),
      ).toEqual({ ok: true })
      expect(seen).toEqual(['http://192.168.1.10:11434/v1/models'])
    })

    it('still refuses a typed loopback or metadata address', async () => {
      const { seen, upstream } = dialled()
      const metadata = { ...upstream, dnsLookup: async () => [{ address: '169.254.169.254', family: 4 as const }] }
      expect(
        await testOrgProviderConnection(
          db,
          { provider: 'custom', url: 'http://llm.internal:11434/v1', apiKey: key },
          metadata,
        ),
      ).toEqual({ ok: false, reason: 'blocked' })
      expect(seen).toEqual([])
    })

    it('tests another URL against a saved connection that has no key', async () => {
      const { id } = await createCustom()
      const { seen, upstream } = dialled()
      expect(
        await testOrgProviderConnection(db, { provider: 'custom', connectionId: id, url: ollamaUrl }, upstream),
      ).toEqual({ ok: true })
      expect(seen).toEqual(['http://192.168.1.10:11434/v1/models'])
    })
  })

  describe('with ORG_PRIVATE_MODEL_URLS_ENABLED=false', () => {
    beforeEach(() => {
      process.env.ORG_PRIVATE_MODEL_URLS_ENABLED = 'false'
      clearSettingsCache()
    })

    afterEach(() => {
      delete process.env.ORG_PRIVATE_MODEL_URLS_ENABLED
      clearSettingsCache()
    })

    it('refuses plain http and a private address for a model provider, as before', async () => {
      expect(
        await thrown(() =>
          createOrgProviderConnection(
            db,
            { provider: 'custom', name: 'C', url: 'http://llm.internal:11434/v1', apiKey: key, actorId },
            { dnsLookup: async () => [{ address: '192.168.1.10', family: 4 }] },
          ),
        ),
      ).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_INVALID' } })
      expect(
        await thrown(() =>
          createOrgProviderConnection(
            db,
            { provider: 'custom', name: 'C', url: 'https://llm.internal:11434/v1', apiKey: key, actorId },
            { dnsLookup: async () => [{ address: '192.168.1.10', family: 4 }] },
          ),
        ),
      ).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_BLOCKED' } })
    })
  })

  describe('deployment connections', () => {
    const plainUrl = 'http://llm.internal:8080/'
    const storedKey = (connectionId: string) =>
      db
        .select({ value: orgSecret.value, boundUrl: orgSecret.boundUrl })
        .from(orgSecret)
        .innerJoin(orgProviderConnection, eq(orgProviderConnection.secretId, orgSecret.id))
        .where(eq(orgProviderConnection.id, connectionId))
    const update = (id: string, change: Omit<Parameters<typeof updateOrgProviderConnection>[1], 'id' | 'actorId'>) =>
      updateOrgProviderConnection(db, { id, actorId, ...change }, deps)

    it('turns an imported plain-http row off without checking its URL, recording no URL change', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      const updated = await update(id, { url: plainUrl, enabled: false })
      expect(updated).toMatchObject({ url: plainUrl, enabled: false, origin: 'deployment' })
      expect((await eventOf(id, 'org_connection.updated'))?.changes).toEqual({ enabled: { from: true, to: false } })
    })

    it('rotates only the key on an imported plain-http row, bound to the same URL', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      await update(id, { apiKey: otherKey })
      expect(await storedKey(id)).toEqual([{ value: otherKey, boundUrl: plainUrl }])
    })

    it('rotates the key of an imported row against its URL as the API shows it, plain-http or masked', async () => {
      const plain = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      await update(plain, { apiKey: otherKey, expectedUrl: (await getOrgProviderConnection(db, plain)).url })
      expect(await storedKey(plain)).toEqual([{ value: otherKey, boundUrl: plainUrl }])

      const credentialedUrl = 'https://user:pass@llm.example.com/v1?tenant=a'
      const masked = await seedDeploymentConnection(db, { provider: 'tinfoil', url: credentialedUrl, key: 'short1' })
      const shown = (await getOrgProviderConnection(db, masked)).url
      expect(shown).toBe('https://***@llm.example.com/v1?***')
      await update(masked, { apiKey: otherKey, expectedUrl: shown })
      expect(await storedKey(masked)).toEqual([{ value: otherKey, boundUrl: credentialedUrl }])

      expect(
        await thrown(() => update(masked, { apiKey: otherKey, expectedUrl: 'https://***@other.example.com/v1?***' })),
      ).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    })

    it('moves an imported plain-http row only to a URL the rules accept, with a new key', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      expect(await thrown(() => update(id, { url: 'ftp://other.internal:8080', apiKey: otherKey }))).toMatchObject({
        statusCode: 400,
        body: { code: 'ORG_URL_INVALID' },
      })
      expect(await thrown(() => update(id, { url: 'https://proxy.example.com' }))).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
      const moved = await update(id, { url: 'https://proxy.example.com', apiKey: otherKey })
      expect(moved.url).toBe('https://proxy.example.com/')
      expect(await storedKey(id)).toEqual([{ value: otherKey, boundUrl: 'https://proxy.example.com/' }])
    })

    it('refuses a name, a URL where the env gave none, and clearing a key on a deployment connection', async () => {
      const anthropic = await seedDeploymentConnection(db, { provider: 'anthropic', key })
      const exa = await seedDeploymentConnection(db, { provider: 'exa', key })
      expect(await thrown(() => update(anthropic, { name: 'Renamed' }))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      expect(await thrown(() => update(exa, { url: 'https://exa.example.com', apiKey: otherKey }))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      expect(await thrown(() => update(anthropic, { apiKey: null }))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_SECRET_REQUIRED' },
      })
    })

    it('removes a deployment connection like any other: key deleted, audited, never imported again', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', key })
      await deleteOrgProviderConnection(db, { id, actorId })
      const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.id, id))
      expect(row.deletedAt).not.toBeNull()
      expect(row.secretId).toBeNull()
      expect(await db.select().from(orgSecret)).toEqual([])
      expect(await eventOf(id, 'org_connection.deleted')).toMatchObject({ metadata: { name: 'anthropic' } })
      expect(await listOrgProviderConnections(db)).toEqual([])
      expect(await listRemovedOrgConnections(db)).toEqual([
        { id, provider: 'anthropic', name: 'anthropic', url: deploymentDefaultUrls.anthropic },
      ])
      const warnings: unknown[] = []
      await importDeploymentProviders(
        db,
        createTestSettings({ anthropicApiKey: 'sk-test-env-key-0123' }),
        { warn: (context) => warnings.push(context), error: () => {} },
        {},
      )
      expect(warnings).toContainEqual(expect.objectContaining({ event: 'deployment_env_ignored', removed: true }))
      expect(await listOrgProviderConnections(db)).toEqual([])
    })

    describe('adding back', () => {
      const removeDeployment = async (provider: Parameters<typeof seedDeploymentConnection>[1]['provider']) => {
        const id = await seedDeploymentConnection(db, { provider, key })
        await deleteOrgProviderConnection(db, { id, actorId })
        return id
      }

      it('restores the removed row: same id, origin and name, the typed key bound, audited', async () => {
        const id = await removeDeployment('anthropic')
        const restored = await createOrgProviderConnection(
          db,
          {
            provider: 'anthropic',
            name: 'Typed name',
            url: deploymentDefaultUrls.anthropic,
            apiKey: otherKey,
            actorId,
          },
          deps,
        )
        expect(restored).toMatchObject({
          id,
          origin: 'deployment',
          name: 'anthropic',
          enabled: true,
          credential: { set: true, last4: 'wxyz' },
        })
        const [secret] = await db.select().from(orgSecret)
        expect(secret).toMatchObject({ value: otherKey, boundUrl: deploymentDefaultUrls.anthropic })
        expect(await eventOf(id, 'org_connection.restored')).toMatchObject({ metadata: { name: 'anthropic' } })
        expect(await createDeploymentConnectionReader(db)('anthropic')).toMatchObject({ id, key: otherKey })
        expect(await listRemovedOrgConnections(db)).toEqual([])
      })

      it('takes the typed name for an admin connection, and the most recently removed one wins', async () => {
        const first = await createOpenAi()
        await deleteOrgProviderConnection(db, { id: first.id, actorId })
        const second = await createOpenAi()
        // Rows can share a millisecond; the restore picks the latest removal.
        await new Promise((resolve) => setTimeout(resolve, 5))
        await deleteOrgProviderConnection(db, { id: second.id, actorId })
        const restored = await createOrgProviderConnection(
          db,
          { provider: 'openai', name: 'Renamed', apiKey: otherKey, actorId },
          deps,
        )
        expect(restored).toMatchObject({ id: second.id, name: 'Renamed', origin: 'admin' })
        expect(await eventOf(second.id, 'org_connection.restored')).toBeDefined()
        expect((await db.select().from(orgProviderConnection)).filter((row) => !row.deletedAt)).toHaveLength(1)
      })

      it('creates a new admin row for a custom URL that matches no removed row', async () => {
        const removed = await createCustom()
        await deleteOrgProviderConnection(db, { id: removed.id, actorId })
        const created = await createOrgProviderConnection(
          db,
          { provider: 'custom', name: 'Other', url: 'https://other.example.com/v1', actorId },
          deps,
        )
        expect(created.id).not.toBe(removed.id)
        const restored = await createCustom()
        expect(restored.id).toBe(removed.id)
      })

      it('needs a key for a provider that takes one, and leaves the row removed', async () => {
        const id = await removeDeployment('anthropic')
        expect(
          await thrown(() =>
            createOrgProviderConnection(
              db,
              { provider: 'anthropic', name: 'A', url: deploymentDefaultUrls.anthropic, actorId },
              deps,
            ),
          ),
        ).toMatchObject({ statusCode: 422, body: { code: 'ORG_SECRET_REQUIRED' } })
        expect((await listRemovedOrgConnections(db)).map((row) => row.id)).toEqual([id])
      })

      it('restores Tinfoil and Exa by their URL, and refuses them without a removed row', async () => {
        for (const provider of ['tinfoil', 'exa'] as const) {
          const input = { provider, name: provider, url: deploymentDefaultUrls[provider], apiKey: key, actorId }
          expect(await thrown(() => createOrgProviderConnection(db, input, deps))).toMatchObject({
            statusCode: 422,
            body: { code: 'ORG_INVALID_REQUEST' },
          })
          const id = await removeDeployment(provider)
          expect(await createOrgProviderConnection(db, input, deps)).toMatchObject({ id, origin: 'deployment' })
        }
      })

      it('restores by id a row whose stored URL the removed list masks, binding the key to the stored URL', async () => {
        const url = 'https://user:secret@proxy.example.com/v1?token=abc'
        const id = await seedDeploymentConnection(db, { provider: 'anthropic', url, key })
        await deleteOrgProviderConnection(db, { id, actorId })
        const [listed] = await listRemovedOrgConnections(db)
        expect(listed.url).not.toContain('secret')
        const restored = await createOrgProviderConnection(
          db,
          { provider: 'anthropic', name: 'A', restoreId: listed.id, apiKey: otherKey, actorId },
          deps,
        )
        expect(restored).toMatchObject({ id, origin: 'deployment' })
        const [secret] = await db.select().from(orgSecret)
        expect(secret).toMatchObject({ value: otherKey, boundUrl: url })
      })

      it('answers 404 for a restore id that is not a removed connection of that provider', async () => {
        const live = await createOpenAi()
        for (const restoreId of ['missing', live.id]) {
          expect(
            await thrown(() =>
              createOrgProviderConnection(
                db,
                { provider: 'openai', name: 'A', restoreId, apiKey: otherKey, actorId },
                deps,
              ),
            ),
          ).toMatchObject({ statusCode: 404, body: { code: 'ORG_CONNECTION_NOT_FOUND' } })
        }
      })

      it('refuses a URL that matches no removed row on a fixed-URL provider', async () => {
        await removeDeployment('anthropic')
        expect(
          await thrown(() =>
            createOrgProviderConnection(
              db,
              { provider: 'anthropic', name: 'A', url: 'https://proxy.example.com', apiKey: key, actorId },
              deps,
            ),
          ),
        ).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
        expect(await listOrgProviderConnections(db)).toEqual([])
      })

      it('restores a deployment row imported on plain http by its stored URL', async () => {
        const url = 'http://localhost:8080/'
        const id = await seedDeploymentConnection(db, { provider: 'anthropic', url, key })
        await deleteOrgProviderConnection(db, { id, actorId })
        const restored = await createOrgProviderConnection(
          db,
          { provider: 'anthropic', name: 'A', url, apiKey: otherKey, actorId },
          deps,
        )
        expect(restored).toMatchObject({ id, url })
      })
    })

    describe('stops', () => {
      const saved = { AGENT_ENABLED: process.env.AGENT_ENABLED, AGENT_MODEL: process.env.AGENT_MODEL }

      afterEach(() => {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) {
            delete process.env[name]
          } else {
            process.env[name] = value
          }
        }
        clearSettingsCache()
      })

      const stopsOf = async (id: string) => (await getOrgProviderConnection(db, id)).stops

      it('names the live models on the connection and nothing else when no feature runs on it', async () => {
        const id = await seedDeploymentConnection(db, { provider: 'anthropic', key })
        await db.insert(orgModel).values([
          {
            id: 'live-b',
            orgId: getCurrentOrganizationId(),
            providerConnectionId: id,
            origin: 'admin',
            name: 'B',
            model: 'b',
          },
          {
            id: 'live-a',
            orgId: getCurrentOrganizationId(),
            providerConnectionId: id,
            origin: 'admin',
            name: 'A',
            model: 'a',
          },
          {
            id: 'gone',
            orgId: getCurrentOrganizationId(),
            providerConnectionId: id,
            origin: 'admin',
            name: 'Gone',
            model: 'g',
            deletedAt: new Date(),
          },
        ])
        expect(await stopsOf(id)).toEqual({ features: [], agents: [], models: ['A', 'B'] })
        expect((await listOrgProviderConnections(db))[0].stops).toEqual({
          features: [],
          agents: [],
          models: ['A', 'B'],
        })
      })

      it('names voice and web search on their providers', async () => {
        expect(await stopsOf(await seedDeploymentConnection(db, { provider: 'tinfoil', key }))).toMatchObject({
          features: ['voice'],
        })
        expect(await stopsOf(await seedDeploymentConnection(db, { provider: 'exa', key }))).toMatchObject({
          features: ['webSearch'],
        })
      })

      it('names the hosted agent only on AGENT_MODEL provider, and only when the agent is enabled', async () => {
        const anthropic = await seedDeploymentConnection(db, { provider: 'anthropic', key })
        const fireworks = await seedDeploymentConnection(db, { provider: 'fireworks', key })
        process.env.AGENT_MODEL = 'claude-opus-5-5'
        clearSettingsCache()
        expect((await stopsOf(anthropic)).features).toEqual([])
        process.env.AGENT_ENABLED = 'true'
        clearSettingsCache()
        expect((await stopsOf(anthropic)).features).toEqual(['hostedAgent'])
        expect((await stopsOf(fireworks)).features).toEqual([])
      })

      it('names no feature on a connection an admin added, since features read only the deployment one', async () => {
        process.env.AGENT_ENABLED = 'true'
        process.env.AGENT_MODEL = 'claude-opus-5-5'
        clearSettingsCache()
        const added = await createOrgProviderConnection(
          db,
          { provider: 'anthropic', name: 'Anthropic two', apiKey: key, actorId },
          deps,
        )
        expect((await stopsOf(added.id)).features).toEqual([])
      })
    })

    it('tests a deployment Anthropic row against its stored URL, and refuses a provider with no check', async () => {
      const id = await seedDeploymentConnection(db, {
        provider: 'anthropic',
        url: 'https://anthropic.example.com/',
        key,
      })
      const seen: { url: string; key: string | null }[] = []
      const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({ url: String(input), key: new Headers(init?.headers).get('x-api-key') })
        return Response.json({ data: [] })
      }) as typeof fetch
      const upstream = { fetchFn, dnsLookup: publicDns }
      expect(await testOrgProviderConnection(db, { provider: 'anthropic', connectionId: id }, upstream)).toEqual({
        ok: true,
      })
      await testOrgProviderConnection(db, { provider: 'anthropic', connectionId: id, apiKey: otherKey }, upstream)
      expect(seen).toEqual([
        { url: 'https://1.2.3.4/v1/models', key },
        { url: 'https://1.2.3.4/v1/models', key: otherKey },
      ])

      const tinfoil = await seedDeploymentConnection(db, { provider: 'tinfoil', key })
      expect(
        await thrown(() => testOrgProviderConnection(db, { provider: 'anthropic', connectionId: tinfoil }, upstream)),
      ).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
    })

    it('tests a typed private http URL on a deployment row under the provider rules, as a save does', async () => {
      const id = await seedDeploymentConnection(db, {
        provider: 'anthropic',
        url: 'https://anthropic.example.com/',
        key,
      })
      const seen: string[] = []
      const fetchFn = (async (input: Parameters<typeof fetch>[0]) => {
        seen.push(String(input))
        return Response.json({ data: [] })
      }) as typeof fetch
      const upstream = { fetchFn, dnsLookup: publicDns }
      expect(
        await testOrgProviderConnection(
          db,
          { provider: 'anthropic', connectionId: id, url: 'http://10.0.0.7:8080', apiKey: otherKey },
          upstream,
        ),
      ).toEqual({ ok: true })
      expect(seen).toEqual(['http://10.0.0.7:8080/v1/models'])
    })

    it('answers 409 testing a deployment row whose key was rebound to another URL meanwhile', async () => {
      const id = await seedDeploymentConnection(db, {
        provider: 'anthropic',
        url: 'https://anthropic.example.com/',
        key,
      })
      await db.update(orgSecret).set({ boundUrl: 'https://elsewhere.example.com/' })
      const upstream = {
        fetchFn: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
        dnsLookup: publicDns,
      }
      expect(
        await thrown(() => testOrgProviderConnection(db, { provider: 'anthropic', connectionId: id }, upstream)),
      ).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    })

    it('refuses to test a typed key once another admin repointed the deployment row', async () => {
      const id = await seedDeploymentConnection(db, {
        provider: 'anthropic',
        url: 'https://anthropic.example.com/',
        key,
      })
      await update(id, { url: 'https://moved.example.com/', apiKey: otherKey })
      const seen: string[] = []
      const fetchFn = (async (input: Parameters<typeof fetch>[0]) => {
        seen.push(String(input))
        return Response.json({ data: [] })
      }) as typeof fetch
      const upstream = { fetchFn, dnsLookup: publicDns }
      const test = (expectedUrl: string) =>
        testOrgProviderConnection(db, { provider: 'anthropic', connectionId: id, apiKey: key, expectedUrl }, upstream)

      expect(await thrown(() => test('https://anthropic.example.com/'))).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
      expect(seen).toEqual([])
      expect(await test('https://moved.example.com/')).toEqual({ ok: true })
    })

    it('still applies the key rules to a key typed on a deployment row', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      for (const apiKey of ['short2', 'has a space 0123']) {
        expect(await thrown(() => update(id, { apiKey }))).toMatchObject({
          statusCode: 422,
          body: { code: 'ORG_SECRET_INVALID' },
        })
      }
    })

    it('masks the userinfo and query of an imported URL in the view and in the audit log, never in the call', async () => {
      const url = 'https://user:secret-pass@gw.example.com/v1?token=secret-query'
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url, key })
      expect((await getOrgProviderConnection(db, id)).url).toBe('https://***@gw.example.com/v1?***')
      await update(id, { url: 'https://proxy.example.com', apiKey: otherKey })
      const recorded = JSON.stringify(await events(id))
      expect(recorded).not.toContain('secret-pass')
      expect(recorded).not.toContain('secret-query')
      expect(recorded).toContain('https://***@gw.example.com/v1?***')
    })

    it('reads the raw imported URL for calls, credentials and all', async () => {
      const url = 'https://user:secret-pass@gw.example.com/v1?token=secret-query'
      await seedDeploymentConnection(db, { provider: 'anthropic', url, key })
      expect(await createDeploymentConnectionReader(db)('anthropic')).toMatchObject({ url, key })
    })
  })
})

// PGlite runs one query at a time, so only a real Postgres shows two saves interleaving.
describe.skipIf(!postgresTestUrl)('org provider connection saves on Postgres', () => {
  let postgresDb: Awaited<ReturnType<typeof createPostgresTestDb>>

  beforeAll(async () => {
    postgresDb = await createPostgresTestDb()
    const now = new Date()
    await postgresDb.db.insert(user).values({
      id: actorId,
      name: 'Admin',
      email: 'admin@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
  })
  afterAll(() => postgresDb.close())

  const holdRow = (change: (tx: typeof postgresDb.db) => Promise<unknown>) => holdInTransaction(postgresDb.db, change)

  const createKeyless = () =>
    createOrgProviderConnection(
      postgresDb.db,
      { provider: 'custom', name: 'Local', url: 'https://models.example.com/v1', actorId },
      deps,
    )

  it('refuses a URL change once a key another save added has committed', async () => {
    const { db } = postgresDb
    const { id } = await createKeyless()
    const other = holdRow((tx) => updateOrgProviderConnection(tx, { id, apiKey: key, actorId }, deps))
    await other.locked
    const repoint = updateOrgProviderConnection(db, { id, url: 'https://other.example.com/v1', actorId }, deps).catch(
      (error: unknown) => error,
    )
    await waitForLockWaiters(db, 1)
    other.release()
    await other.done
    expect(await repoint).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.id, id))
    expect(row.url).toBe('https://models.example.com/v1')
  })

  it('leaves no key on a connection another save removed meanwhile', async () => {
    const { db } = postgresDb
    const { id } = await createKeyless()
    const secretsBefore = await db.$count(orgSecret)
    const removal = holdRow((tx) => deleteOrgProviderConnection(tx, { id, actorId }))
    await removal.locked
    const rekey = updateOrgProviderConnection(db, { id, apiKey: key, actorId }, deps).catch((error: unknown) => error)
    await waitForLockWaiters(db, 1)
    removal.release()
    await removal.done
    expect(await rekey).toMatchObject({ statusCode: 404, body: { code: 'ORG_CONNECTION_NOT_FOUND' } })
    const [row] = await db.select().from(orgProviderConnection).where(eq(orgProviderConnection.id, id))
    expect(row.secretId).toBeNull()
    expect(await db.$count(orgSecret)).toBe(secretsBefore)
  })
})
