/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgProviderConnection, orgSecret, user } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { seedDeploymentConnection } from '@/test-utils/deployment-connections'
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

  it('refuses a custom URL that resolves to a private address', async () => {
    const privateDns: DnsLookup = async () => [{ address: '192.168.1.10', family: 4 }]
    const error = await thrown(() =>
      createOrgProviderConnection(
        db,
        { provider: 'custom', name: 'C', url: 'https://intranet.example.com/v1', actorId },
        { dnsLookup: privateDns },
      ),
    )
    expect(error).toMatchObject({ statusCode: 400, body: { code: 'ORG_URL_BLOCKED' } })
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

  it('writes nothing for a change that changes nothing', async () => {
    const { id } = await createOpenAi()
    await updateOrgProviderConnection(db, { id, name: 'OpenAI', enabled: true, actorId }, deps)
    expect((await events(id)).map((event) => event.action)).toEqual(['org_connection.created'])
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

    it('moves an imported plain-http row only to a URL the rules accept, with a new key', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', url: plainUrl, key: 'short1' })
      expect(await thrown(() => update(id, { url: 'http://other.internal:8080', apiKey: otherKey }))).toMatchObject({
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

    it('refuses a name, a URL where the env gave none, and clearing a key on anything but Haystack', async () => {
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

      const haystack = await seedDeploymentConnection(db, { provider: 'haystack', key })
      expect((await update(haystack, { apiKey: null })).credential).toEqual({ set: false })
    })

    it('refuses removing a deployment connection with a 409, recorded as denied', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'anthropic', key })
      expect(await thrown(() => deleteOrgProviderConnection(db, { id, actorId }))).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_CONNECTION_DEPLOYMENT' },
      })
      expect(await eventOf(id, 'org_connection.deleted', 'denied')).toBeDefined()
      expect(await getOrgProviderConnection(db, id)).toMatchObject({ id })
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

    it('lists the Haystack workspace from the row config', async () => {
      const id = await seedDeploymentConnection(db, { provider: 'haystack', workspace: 'docs' })
      expect(await getOrgProviderConnection(db, id)).toMatchObject({ config: { workspace: 'docs' } })
    })
  })

  it('shows only "set" for a key under 12 characters, and the last 4 from 12', async () => {
    const short = await createOrgProviderConnection(
      db,
      { provider: 'openai', name: 'Short', apiKey: 'sk-0123456X', actorId },
      deps,
    )
    const long = await createOrgProviderConnection(
      db,
      { provider: 'openai', name: 'Long', apiKey: 'sk-01234567X', actorId },
      deps,
    )
    expect(short.credential).toEqual({ set: true, last4: null })
    expect(long.credential).toEqual({ set: true, last4: '567X' })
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
