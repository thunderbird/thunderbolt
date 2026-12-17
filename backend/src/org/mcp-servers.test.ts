/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { auditEvent, orgMcpServer, orgSecret, user } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { createPostgresTestDb, holdInTransaction, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { type FakeMcpServer, startFakeMcpServer } from '@/test-utils/fake-mcp-server'
import { realFetch } from '@/test-utils/real-fetch'
import type { DnsLookup } from '@/utils/url-validation'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  createOrgMcpServer,
  deleteOrgMcpServer,
  listMemberMcpServers,
  listOrgMcpServers,
  testOrgMcpServer,
  updateOrgMcpServer,
} from './mcp-servers'

const token = 'sk-test-mcp-token-0123'
const otherToken = 'sk-test-mcp-other-wxyz'
const actorId = 'admin-1'
const publicDns: DnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]
const deps = { dnsLookup: publicDns }
const url = 'https://mcp.example.com/mcp/'

/** What a call threw, or null. */
const thrown = async (call: () => Promise<unknown>) => {
  try {
    await call()
    return null
  } catch (error) {
    return error
  }
}

describe('org MCP servers', () => {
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
  const createKeyed = (name = 'Docs') => createOrgMcpServer(db, { name, type: 'http', url, token, actorId }, deps)

  it('creates a server with its key, keeping a trailing slash, and shows only the last 4', async () => {
    const created = await createKeyed()
    expect(created).toMatchObject({
      name: 'Docs',
      type: 'http',
      url,
      enabled: true,
      credential: { set: true, last4: '0123' },
    })
    expect(await db.select({ boundUrl: orgSecret.boundUrl }).from(orgSecret)).toEqual([{ boundUrl: url }])
    expect(JSON.stringify(await listOrgMcpServers(db))).not.toContain(token)
    expect(await events(created.id)).toMatchObject([
      { action: 'org_mcp_server.created', metadata: { name: 'Docs', type: 'http', credential: 'set' } },
    ])
  })

  it('renames, toggles, replaces and clears the key, recording what changed but never the key', async () => {
    const { id } = await createKeyed()
    await updateOrgMcpServer(db, { id, name: 'Docs 2', enabled: false, actorId }, deps)
    await updateOrgMcpServer(db, { id, token: otherToken, actorId }, deps)
    const cleared = await updateOrgMcpServer(db, { id, token: null, actorId }, deps)
    expect(cleared).toMatchObject({ name: 'Docs 2', enabled: false, credential: { set: false } })
    expect(await db.select().from(orgSecret)).toEqual([])

    const changes = (await events(id))
      .filter((event) => event.action === 'org_mcp_server.updated')
      .map((e) => e.changes)
    expect(changes).toHaveLength(3)
    expect(changes).toEqual(
      expect.arrayContaining([
        { name: { from: 'Docs', to: 'Docs 2' }, enabled: { from: true, to: false } },
        { credential: { from: 'set', to: 'set' } },
        { credential: { from: 'set', to: 'unset' } },
      ]),
    )
    const logged = JSON.stringify(await events(id))
    for (const secret of [token, otherToken, 'wxyz']) {
      expect(logged).not.toContain(secret)
    }
  })

  it('refuses a new key typed against a URL another admin has since changed', async () => {
    const { id } = await createKeyed()
    await updateOrgMcpServer(
      db,
      { id, url: 'https://other.example.com/mcp', token: 'sk-test-second-admin-0000', actorId },
      deps,
    )
    const error = await thrown(() =>
      updateOrgMcpServer(db, { id, expectedUrl: url, token: 'sk-test-first-admin-0000', actorId }, deps),
    )
    expect(error).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    expect(await eventOf(id, 'org_mcp_server.updated', 'denied')).toMatchObject({ reason: 'ORG_SECRET_URL_CHANGED' })
  })

  it('refuses a URL change without a new key with a 409 and a denied event, and allows one with the clear', async () => {
    const { id } = await createKeyed()
    const error = await thrown(() =>
      updateOrgMcpServer(db, { id, url: 'https://other.example.com/mcp', actorId }, deps),
    )
    expect(error).toMatchObject({ statusCode: 409, body: { code: 'ORG_SECRET_URL_CHANGED' } })
    expect(await events(id)).toHaveLength(2)
    expect(await eventOf(id, 'org_mcp_server.updated', 'denied')).toMatchObject({ reason: 'ORG_SECRET_URL_CHANGED' })

    const moved = await updateOrgMcpServer(db, { id, url: 'https://other.example.com/mcp', token: null, actorId }, deps)
    expect(moved).toMatchObject({ url: 'https://other.example.com/mcp', credential: { set: false } })
  })

  describe('never keys an SSE server', () => {
    it('refuses creating one with a key', async () => {
      const error = await thrown(() => createOrgMcpServer(db, { name: 'S', type: 'sse', url, token, actorId }, deps))
      expect(error).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
      expect(await db.select().from(orgMcpServer)).toEqual([])
    })

    it('refuses turning a keyed HTTP server into SSE, or keying an SSE one', async () => {
      const { id } = await createKeyed()
      expect(await thrown(() => updateOrgMcpServer(db, { id, type: 'sse', actorId }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      const sse = await createOrgMcpServer(db, { name: 'S', type: 'sse', url, actorId }, deps)
      expect(await thrown(() => updateOrgMcpServer(db, { id: sse.id, token, actorId }, deps))).toMatchObject({
        statusCode: 422,
      })
      expect(await db.select().from(orgSecret)).toHaveLength(1)
    })

    it('turns a keyed HTTP server into SSE when the key is cleared with it', async () => {
      const { id } = await createKeyed()
      const sse = await updateOrgMcpServer(db, { id, type: 'sse', token: null, actorId }, deps)
      expect(sse).toMatchObject({ type: 'sse', credential: { set: false } })
      expect(await db.select().from(orgSecret)).toEqual([])
    })
  })

  it('soft-deletes a server and hard-deletes its key', async () => {
    const { id } = await createKeyed()
    await deleteOrgMcpServer(db, { id, actorId })
    const [row] = await db.select().from(orgMcpServer).where(eq(orgMcpServer.id, id))
    expect(row.deletedAt).not.toBeNull()
    expect(await db.select().from(orgSecret)).toEqual([])
    expect(await eventOf(id, 'org_mcp_server.deleted')).toMatchObject({ metadata: { name: 'Docs' } })
  })

  it('lists live, enabled servers for members, with viaProxy following the key and no key fields', async () => {
    const keyed = await createKeyed('B keyed')
    const keyless = await createOrgMcpServer(db, { name: 'A keyless', type: 'sse', url, actorId }, deps)
    const off = await createOrgMcpServer(db, { name: 'C off', type: 'http', url, actorId }, deps)
    await updateOrgMcpServer(db, { id: off.id, enabled: false, actorId }, deps)
    const removed = await createOrgMcpServer(db, { name: 'D removed', type: 'http', url, actorId }, deps)
    await deleteOrgMcpServer(db, { id: removed.id, actorId })

    const listed = await listMemberMcpServers(db)
    expect(listed).toEqual([
      { id: keyless.id, name: 'A keyless', type: 'sse', url, viaProxy: false },
      { id: keyed.id, name: 'B keyed', type: 'http', url, viaProxy: true },
    ])
    expect(JSON.stringify(listed)).not.toContain(token)
  })

  describe('testOrgMcpServer', () => {
    const fakes: FakeMcpServer[] = []
    afterEach(() => {
      for (const fake of fakes.splice(0)) {
        fake.stop()
      }
    })

    it('tests a saved server as stored, whatever type and URL the body names', async () => {
      const fake = startFakeMcpServer([{ name: 'echo' }])
      fakes.push(fake)
      const { id } = await createOrgMcpServer(db, { name: 'Local', type: 'http', url: fake.url, token, actorId }, deps)
      const result = await testOrgMcpServer(
        db,
        { type: 'sse', url: 'https://attacker.example.com/mcp', serverId: id },
        { fetchFn: realFetch },
      )
      expect(result).toEqual({ ok: true, tools: ['echo'] })
      expect(fake.requests.some((request) => request.headers.get('authorization') === `Bearer ${token}`)).toBe(true)
    })

    it('answers 409 when the stored key was rebound to another URL meanwhile', async () => {
      const { id } = await createKeyed()
      await db.update(orgSecret).set({ boundUrl: 'https://elsewhere.example.com/mcp' })
      expect(await thrown(() => testOrgMcpServer(db, { type: 'http', url, serverId: id }, deps))).toMatchObject({
        statusCode: 409,
        body: { code: 'ORG_SECRET_URL_CHANGED' },
      })
    })

    it('refuses an SSE test with a typed key, or a stored one', async () => {
      expect(await thrown(() => testOrgMcpServer(db, { type: 'sse', url, token }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
      // No save leaves an SSE server keyed; a row written past the service still never gets its key sent.
      const { id } = await createKeyed()
      await db.update(orgMcpServer).set({ type: 'sse' }).where(eq(orgMcpServer.id, id))
      expect(await thrown(() => testOrgMcpServer(db, { type: 'http', url, serverId: id }, deps))).toMatchObject({
        statusCode: 422,
        body: { code: 'ORG_INVALID_REQUEST' },
      })
    })
  })
})

// PGlite runs one query at a time, so only a real Postgres shows two saves interleaving.
describe.skipIf(!postgresTestUrl)('org MCP server saves on Postgres', () => {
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

  it('refuses turning a server into SSE once a key another save added has committed', async () => {
    const { db } = postgresDb
    const { id } = await createOrgMcpServer(db, { name: 'Keyless', type: 'http', url, actorId }, deps)
    const other = holdRow((tx) => updateOrgMcpServer(tx, { id, token, actorId }, deps))
    await other.locked
    const toSse = updateOrgMcpServer(db, { id, type: 'sse', actorId }, deps).catch((error: unknown) => error)
    await waitForLockWaiters(db, 1)
    other.release()
    await other.done
    expect(await toSse).toMatchObject({ statusCode: 422, body: { code: 'ORG_INVALID_REQUEST' } })
    const [row] = await db.select().from(orgMcpServer).where(eq(orgMcpServer.id, id))
    expect(row).toMatchObject({ type: 'http' })
    expect(row.secretId).not.toBeNull()
  })

  it('leaves no key on a server another save removed meanwhile', async () => {
    const { db } = postgresDb
    const { id } = await createOrgMcpServer(db, { name: 'Doomed', type: 'http', url, actorId }, deps)
    const secretsBefore = await db.$count(orgSecret)
    const removal = holdRow((tx) => deleteOrgMcpServer(tx, { id, actorId }))
    await removal.locked
    const rekey = updateOrgMcpServer(db, { id, token, actorId }, deps).catch((error: unknown) => error)
    await waitForLockWaiters(db, 1)
    removal.release()
    await removal.done
    expect(await rekey).toMatchObject({ statusCode: 404, body: { code: 'ORG_MCP_SERVER_NOT_FOUND' } })
    const [row] = await db.select().from(orgMcpServer).where(eq(orgMcpServer.id, id))
    expect(row.secretId).toBeNull()
    expect(await db.$count(orgSecret)).toBe(secretsBefore)
  })
})
