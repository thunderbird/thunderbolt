/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { getSettings } from '@/config/settings'
import { apikey, auditEvent, memberRoleGrant, orgMembership, session, user } from '@/db/schema'
import { signAdminPass } from '@/identity/admin-pass'
import { createAdminApiKey, createPersonalApiKey, currentSessionId, harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin, insertTestUsers } from '@/test-utils/identity'
import { createSessionCookie } from '@/test-utils/session-cookie'
import type {
  ResetUsageQuotaBody,
  ResolveUsageRequestBody,
  UpdateMemberBody,
  UsageQuotaSettings,
} from '@shared/admin-api'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { resultRows } from '@/db/result-rows'
import { createAdminApp, isSchemaCurrent, latestMigrationTime, waitForSchema } from './admin-server'

type AdminApp = Awaited<ReturnType<typeof createAdminApp>>

describe('waiting for the schema', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createTestApp()
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  it('reads the newest migration from the journal this build ships', async () => {
    const journal = (await Bun.file('drizzle/meta/_journal.json').json()) as { entries: { when: number }[] }
    expect(await latestMigrationTime()).toBe(journal.entries.at(-1)!.when)
  })

  it('reads a database the public server migrated as current, and one behind this build as not', async () => {
    const latest = await latestMigrationTime()
    expect(await isSchemaCurrent(harness.db, latest)).toBe(true)
    expect(await isSchemaCurrent(harness.db, latest + 1)).toBe(false)
  })

  it('reads a database with no migrations table as not migrated yet', async () => {
    const missing = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('relation "drizzle.__drizzle_migrations" does not exist'), { code: '42P01' }),
    })
    const noSchema = Object.assign(new Error('schema "drizzle" does not exist'), { code: '3F000' })
    for (const error of [missing, noSchema, { cause: { code: '42P01' } }]) {
      expect(await isSchemaCurrent({ execute: () => Promise.reject(error) } as never, 1)).toBe(false)
    }
  })

  it('throws any other failure instead of waiting it out', async () => {
    const wrongPassword = Object.assign(new Error('password authentication failed'), { code: '28P01' })
    await expect(isSchemaCurrent({ execute: () => Promise.reject(wrongPassword) } as never, 1)).rejects.toBe(
      wrongPassword,
    )
  })
})

describe('resultRows', () => {
  it('reads both drivers: postgres-js answers an array, PGlite an object holding rows', () => {
    expect(resultRows([{ applied: 1 }])).toEqual([{ applied: 1 }])
    expect(resultRows({ rows: [{ applied: 1 }], fields: [] })).toEqual([{ applied: 1 }])
    expect(resultRows([])).toEqual([])
  })
})

describe('waitForSchema', () => {
  /** A database whose migrations table holds the latest migration from the `appliedOnCall`-th query on. */
  const migratingDatabase = (appliedOnCall: number) => {
    const state = { calls: 0 }
    const database = {
      execute: async () => {
        state.calls += 1
        return state.calls >= appliedOnCall ? [{ applied: 1 }] : []
      },
    }
    return { database: database as never, state }
  }

  /** A clock that moves only when the wait sleeps. */
  const fakeTime = () => {
    const clock = { now: 0, sleeps: [] as number[] }
    return {
      clock,
      now: () => clock.now,
      sleep: async (ms: number) => {
        clock.sleeps.push(ms)
        clock.now += ms
      },
    }
  }

  it('returns at once for a current schema', async () => {
    const lines: string[] = []
    const { database } = migratingDatabase(1)
    const time = fakeTime()

    await waitForSchema(database, { info: (line: string) => lines.push(line) }, { latestMigrationTime: 1, ...time })

    expect(lines).toEqual([])
    expect(time.clock.sleeps).toEqual([])
  })

  it('polls every 2 s until the public server has migrated', async () => {
    const { database, state } = migratingDatabase(4)
    const time = fakeTime()

    await waitForSchema(database, { info: () => {} }, { latestMigrationTime: 1, ...time })

    expect(state.calls).toBe(4)
    expect(time.clock.sleeps).toEqual([2_000, 2_000, 2_000])
  })

  it('gives up with a clear error after 5 minutes', async () => {
    const { database, state } = migratingDatabase(Number.POSITIVE_INFINITY)
    const time = fakeTime()

    await expect(waitForSchema(database, { info: () => {} }, { latestMigrationTime: 1, ...time })).rejects.toThrow(
      'The database schema is behind this build',
    )
    expect(time.clock.now).toBe(5 * 60_000)
    expect(state.calls).toBe(151)
  })

  it('stops at a failure that is not a missing table', async () => {
    const refused = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })
    const time = fakeTime()

    await expect(
      waitForSchema(
        { execute: () => Promise.reject(refused) } as never,
        { info: () => {} },
        { latestMigrationTime: 1, ...time },
      ),
    ).rejects.toBe(refused)
    expect(time.clock.sleeps).toEqual([])
  })
})

describe('the admin server', () => {
  let harness: TestAppHandle
  let adminApp: AdminApp
  let userId: string
  let sessionId: string
  let logLines: string[]

  beforeEach(async () => {
    harness = await createTestApp()
    logLines = []
    adminApp = await createAdminApp({ database: harness.db, logger: { info: (line: string) => logLines.push(line) } })
    userId = await harnessUserId(harness)
    sessionId = await currentSessionId(harness)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const grantAdmin = (id = userId) => grantTestAdmin(harness.db, id)

  const passFor = async (claims = { userId, sessionId }) => (await signAdminPass(claims, getSettings())).pass

  const call = (headers: Record<string, string>, path = '/v1/admin/members', init: RequestInit = {}) =>
    adminApp.handle(new Request(`http://localhost${path}`, { ...init, headers: { ...headers, ...init.headers } }))

  const withPass = async (path?: string, init?: RequestInit) =>
    call({ Authorization: `Bearer ${await passFor()}` }, path, init)

  const denials = () => harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'admin.access_denied'))

  it('answers its health check without credentials', async () => {
    const response = await adminApp.handle(new Request('http://localhost/v1/health'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  describe('with a pass', () => {
    it("serves an admin's request", async () => {
      await grantAdmin()
      expect((await withPass()).status).toBe(200)
    })

    it('refuses a pass whose session has signed out', async () => {
      await grantAdmin()
      const pass = await passFor()
      const signOut = await harness.app.handle(
        new Request('http://localhost/v1/api/auth/sign-out', {
          method: 'POST',
          headers: authHeaders(harness.bearerToken),
        }),
      )
      expect(signOut.status).toBe(200)

      const response = await call({ Authorization: `Bearer ${pass}` })
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
    })

    it('refuses a pass whose session has expired', async () => {
      await grantAdmin()
      await harness.db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(session.id, sessionId))

      expect((await withPass()).status).toBe(401)
    })

    it("refuses a pass that names one user and another user's session", async () => {
      await grantAdmin()
      const otherId = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: otherId, name: 'Other', email: `${otherId}@example.com` })
      const otherSessionId = crypto.randomUUID()
      await harness.db.insert(session).values({
        id: otherSessionId,
        token: crypto.randomUUID(),
        userId: otherId,
        expiresAt: new Date(Date.now() + 60_000),
      })

      expect(
        (await call({ Authorization: `Bearer ${await passFor({ userId, sessionId: otherSessionId })}` })).status,
      ).toBe(401)
      expect((await call({ Authorization: `Bearer ${await passFor({ userId: otherId, sessionId })}` })).status).toBe(
        401,
      )
    })

    it('refuses a pass signed with another secret', async () => {
      await grantAdmin()
      const { pass } = await signAdminPass(
        { userId, sessionId },
        { ...getSettings(), betterAuthSecret: 'another-deployment-secret-0987654321' },
      )
      expect((await call({ Authorization: `Bearer ${pass}` })).status).toBe(401)
    })

    it('answers a blocked admin 401, and records no denial', async () => {
      await grantAdmin()
      await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

      expect((await withPass()).status).toBe(401)
      expect(await denials()).toEqual([])
    })

    it('answers a demoted admin 403 on their next request, and records the denial', async () => {
      await grantAdmin()
      expect((await withPass()).status).toBe(200)
      await harness.db.delete(memberRoleGrant)

      const response = await withPass()
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
      expect(await denials()).toMatchObject([{ actorId: userId, metadata: { path: '/v1/admin/members' } }])
    })

    it('answers an anonymous user 403, and records no denial', async () => {
      await grantAdmin()
      await harness.db.update(user).set({ isAnonymous: true }).where(eq(user.id, userId))

      expect((await withPass()).status).toBe(403)
      expect(await denials()).toEqual([])
    })

    it('refuses a request that carries both a pass and an API key', async () => {
      await grantAdmin()
      const { key } = await createAdminApiKey(harness, 'Both')

      expect((await call({ Authorization: `Bearer ${await passFor()}`, 'x-api-key': key })).status).toBe(401)
    })

    it('records the pass holder as the actor of what they change', async () => {
      await grantAdmin()
      const response = await withPass('/v1/admin/groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ops' }),
      })
      expect(response.status).toBe(200)

      const [event] = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'local_group.created'))
      expect(event).toMatchObject({ actorType: 'user', actorId: userId })
      expect(event.metadata).not.toHaveProperty('apiKeyId')
    })

    it('keeps the pass out of every log line', async () => {
      await grantAdmin()
      const pass = await passFor()
      await call({ Authorization: `Bearer ${pass}` })
      await call({ Authorization: `Bearer ${pass}` }, '/v1/admin/does-not-exist')
      await harness.db.delete(session)
      await call({ Authorization: `Bearer ${pass}` })

      expect(logLines.length).toBe(3)
      expect(logLines.filter((line) => line.includes(pass) || line.includes(pass.split('.')[2]))).toEqual([])
    })
  })

  describe('with an app credential', () => {
    beforeEach(() => grantAdmin())

    it("refuses an admin's app bearer token", async () => {
      const response = await call(authHeaders(harness.bearerToken))
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
    })

    it("refuses an admin's session cookie", async () => {
      const auth = createAuth(harness.db)
      const cookie = await createSessionCookie(auth, harness.db)
      // The cookie works on the public server; the admin server never reads it.
      const publicSession = await harness.app.handle(
        new Request('http://localhost/v1/api/auth/get-session', { headers: { cookie } }),
      )
      const signedIn = (await publicSession.json()) as { user: { id: string }; session: { id: string } }
      await grantAdmin(signedIn.user.id)

      expect((await call({ cookie })).status).toBe(401)
      const pass = await passFor({ userId: signedIn.user.id, sessionId: signedIn.session.id })
      expect((await call({ Authorization: `Bearer ${pass}` })).status).toBe(200)
      expect((await call({ cookie, Authorization: `Bearer ${harness.bearerToken}` })).status).toBe(401)
    })

    it("refuses an admin's personal API key", async () => {
      const { key } = await createPersonalApiKey(harness, 'Personal')

      expect((await call({ 'x-api-key': key })).status).toBe(401)
    })

    it('refuses a client that asks the public server for a key with permissions', async () => {
      const created = await harness.app.handle(
        new Request('http://localhost/v1/api/auth/api-key/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders(harness.bearerToken) },
          body: JSON.stringify({ name: 'Escalate', permissions: { admin: ['access'] } }),
        }),
      )

      expect(created.status).toBe(400)
      expect(await created.json()).toMatchObject({ code: 'SERVER_ONLY_PROPERTY' })
      expect(await harness.db.$count(apikey)).toBe(0)
    })
  })

  describe('with an admin API key', () => {
    it("serves an admin owner's key, and records the key on what it changes", async () => {
      await grantAdmin()
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')

      expect((await call({ 'x-api-key': key })).status).toBe(200)
      const response = await call({ 'x-api-key': key }, '/v1/admin/groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Ops' }),
      })
      expect(response.status).toBe(200)
      const [event] = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'local_group.created'))
      expect(event).toMatchObject({ actorId: userId, metadata: { apiKeyId: id } })
    })

    it('stops working once its owner is demoted, and records the denial with the key', async () => {
      await grantAdmin()
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')
      await harness.db.delete(memberRoleGrant)

      expect((await call({ 'x-api-key': key })).status).toBe(403)
      expect(await denials()).toMatchObject([{ actorId: userId, metadata: { apiKeyId: id } }])
    })

    it('stops working once its owner is blocked', async () => {
      await grantAdmin()
      const { key } = await createAdminApiKey(harness, 'Deploy bot')
      await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

      expect((await call({ 'x-api-key': key })).status).toBe(401)
    })

    it('stops working once it expires', async () => {
      await grantAdmin()
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')
      await harness.db
        .update(apikey)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(apikey.id, id))

      expect((await call({ 'x-api-key': key })).status).toBe(401)
    })

    it('refuses a made-up key', async () => {
      await grantAdmin()
      expect((await call({ 'x-api-key': 'not-a-key' })).status).toBe(401)
    })
  })

  describe('admin API keys', () => {
    beforeEach(() => grantAdmin())

    const issue = (headers: Record<string, string>, body = { name: 'Deploy bot' }) =>
      call(headers, '/v1/admin/api-keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    const passHeaders = async () => ({ Authorization: `Bearer ${await passFor()}` })

    it('issues a key to the calling admin, shows its secret once, and audits it', async () => {
      const response = await issue(await passHeaders())
      expect(response.status).toBe(200)
      const issued = (await response.json()) as { id: string; key: string; ownerId: string; expiresAt: string }
      expect(issued.ownerId).toBe(userId)
      expect(issued.expiresAt).toBeTruthy()

      expect((await call({ 'x-api-key': issued.key })).status).toBe(200)
      const listed = await (await call(await passHeaders(), '/v1/admin/api-keys')).json()
      expect(listed).toMatchObject({ items: [{ id: issued.id, name: 'Deploy bot', ownerId: userId }] })
      expect(JSON.stringify(listed)).not.toContain(issued.key)
      const events = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'admin_api_key.issued'))
      expect(events).toMatchObject([{ actorId: userId, targetType: 'api_key', targetId: issued.id }])
      expect(JSON.stringify(events)).not.toContain(issued.key)
      expect(logLines.filter((line) => line.includes(issued.key))).toEqual([])
    })

    it("lists no personal keys, and no admin key of someone who isn't a member", async () => {
      await createPersonalApiKey(harness, 'Personal')
      const outsiderId = crypto.randomUUID()
      await harness.db.insert(user).values({ id: outsiderId, name: 'Outsider', email: `${outsiderId}@example.com` })
      await createAuth(harness.db, {}, { adminApiKeys: true }).api.createApiKey({
        body: { configId: 'admin', userId: outsiderId, name: 'Outsider', permissions: { admin: ['access'] } },
      })

      expect(await (await call(await passHeaders(), '/v1/admin/api-keys')).json()).toEqual({ items: [] })
    })

    it('refuses a name past the api-key limit', async () => {
      expect((await issue(await passHeaders(), { name: 'x'.repeat(33) })).status).toBe(422)
      expect(await harness.db.$count(apikey)).toBe(0)
    })

    it('refuses to issue a key to a caller who holds only a key', async () => {
      const { key } = await createAdminApiKey(harness, 'Deploy bot')

      const response = await issue({ 'x-api-key': key })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'PASS_REQUIRED' })
      expect(await harness.db.$count(apikey)).toBe(1)
    })

    it('rejects mixed credentials and stale admin passes before changing quotas', async () => {
      const { key } = await createAdminApiKey(harness, 'Usage manager')
      const headers = await passHeaders()
      const reset = (credentials: Record<string, string>) =>
        call(credentials, '/v1/admin/usage-resets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: { kind: 'organization' }, window: 'month' }),
        })
      expect((await reset({})).status).toBe(401)
      expect((await reset({ ...headers, 'x-api-key': key })).status).toBe(401)
      await harness.db.delete(memberRoleGrant)
      expect((await reset(headers)).status).toBe(403)
      await harness.db.delete(session).where(eq(session.id, sessionId))
      expect((await reset(headers)).status).toBe(401)
      expect(await harness.db.$count(auditEvent, eq(auditEvent.action, 'usage_quota.reset'))).toBe(0)
    })

    it('lets a key edit rolling limits but requires a pass for resets and request decisions', async () => {
      const { id, key } = await createAdminApiKey(harness, 'Usage manager')
      const headers = { 'x-api-key': key }
      const write = (
        method: string,
        path: string,
        body: ResetUsageQuotaBody | ResolveUsageRequestBody | Partial<UsageQuotaSettings>,
      ) =>
        call(headers, `/v1/admin/${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      expect((await call(headers, '/v1/admin/usage-requests')).status).toBe(200)
      expect((await call(headers, '/v1/admin/usage-quotas')).status).toBe(200)
      expect((await write('PATCH', 'usage-quotas', { registeredSevenDayCents: 90 })).status).toBe(200)
      const [event] = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'usage_quota.updated'))
      expect(event).toMatchObject({ actorId: userId, metadata: { apiKeyId: id } })
      for (const response of [
        await write('POST', 'usage-resets', { target: { kind: 'organization' }, window: 'all' }),
        await write('POST', 'usage-resets', { target: { kind: 'member', userId: 'unknown' }, window: '5h' }),
        await write('POST', 'usage-requests/unknown/resolve', { action: 'dismiss' }),
      ]) {
        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({ code: 'PASS_REQUIRED' })
      }
    })

    it('refuses a caller who holds only a key a role grant and SCIM credentials, which would outlive its revocation', async () => {
      const { key } = await createAdminApiKey(harness, 'Deploy bot')
      const other = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: other, name: 'Other', email: `${other}@example.com` })
      const attempt = (path: string, body: { name?: string; role?: string }) =>
        call({ 'x-api-key': key }, path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const refused = [
        await attempt(`/v1/admin/members/${other}/roles`, { role: 'admin' }),
        await attempt('/v1/admin/connections/scim', { name: 'Evil' }),
        await attempt('/v1/admin/connections/some-connection/scim/credentials', {}),
      ]

      for (const response of refused) {
        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({ code: 'PASS_REQUIRED' })
      }
      expect(await harness.db.$count(memberRoleGrant, eq(memberRoleGrant.source, 'local'))).toBe(1)
    })

    it('refuses a caller who holds only a key an email change, but lets it rename a member', async () => {
      const { key } = await createAdminApiKey(harness, 'Deploy bot')
      const other = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: other, name: 'Other', email: `${other}@example.com` })
      const patch = (body: UpdateMemberBody) =>
        call({ 'x-api-key': key }, `/v1/admin/members/${other}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const refused = await patch({ email: 'evil@example.com' })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ code: 'PASS_REQUIRED' })
      expect((await patch({ name: 'Renamed' })).status).toBe(200)
      const [row] = await harness.db.select().from(user).where(eq(user.id, other))
      expect(row).toMatchObject({ name: 'Renamed', email: `${other}@example.com` })
    })

    it('refuses a caller who holds only a key a member purge, but lets a pass purge one', async () => {
      const { key } = await createAdminApiKey(harness, 'Deploy bot')
      const other = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: other, name: 'Other', email: `${other}@example.com` })
      const purge = (headers: Record<string, string>) =>
        call(headers, `/v1/admin/members/${other}`, { method: 'DELETE' })

      const refused = await purge({ 'x-api-key': key })
      expect(refused.status).toBe(403)
      expect(await refused.json()).toEqual({ code: 'PASS_REQUIRED' })
      expect(await harness.db.$count(user, eq(user.id, other))).toBe(1)

      expect((await purge(await passHeaders())).status).toBe(200)
      expect(await harness.db.$count(user, eq(user.id, other))).toBe(0)
    })

    it('lets a caller who holds a pass change a member email', async () => {
      const other = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: other, name: 'Other', email: `${other}@example.com` })

      const response = await call(await passHeaders(), `/v1/admin/members/${other}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.com' }),
      })

      expect(response.status).toBe(200)
    })

    it('still grants a role to a caller who holds a pass', async () => {
      const other = crypto.randomUUID()
      await insertTestUsers(harness.db, { id: other, name: 'Other', email: `${other}@example.com` })

      const response = await call(await passHeaders(), `/v1/admin/members/${other}/roles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'admin' }),
      })

      expect(response.status).toBe(200)
    })

    it('revokes a key at once, and audits it', async () => {
      const { id, key } = await createAdminApiKey(harness, 'Deploy bot')

      const revoked = await call(await passHeaders(), `/v1/admin/api-keys/${id}`, { method: 'DELETE' })
      expect(revoked.status).toBe(204)
      expect((await call({ 'x-api-key': key })).status).toBe(401)
      const events = await harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'admin_api_key.revoked'))
      expect(events).toMatchObject([{ actorId: userId, targetType: 'api_key', targetId: id }])

      const again = await call(await passHeaders(), `/v1/admin/api-keys/${id}`, { method: 'DELETE' })
      expect(again.status).toBe(404)
      expect(await again.json()).toEqual({ code: 'API_KEY_NOT_FOUND' })
    })

    it("won't revoke a personal key", async () => {
      const { id } = await createPersonalApiKey(harness, 'Personal')

      expect((await call(await passHeaders(), `/v1/admin/api-keys/${id}`, { method: 'DELETE' })).status).toBe(404)
      expect(await harness.db.$count(apikey, eq(apikey.id, id))).toBe(1)
    })
  })

  describe('an admin API key on the public server', () => {
    beforeEach(() => grantAdmin())

    type PublicKeyInput = {
      name?: string
      keyId?: string
      configId?: string
      enabled?: boolean
      expiresIn?: number | null
    }
    const publicCall = (path: string, headers: Record<string, string>, body?: PublicKeyInput) =>
      harness.app.handle(
        new Request(`http://localhost/v1/api/auth${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )

    const storedKey = async (id: string) => {
      const [row] = await harness.db.select().from(apikey).where(eq(apikey.id, id))
      return row
    }

    it('is no session there, so it can sign in to nothing and mint no personal key', async () => {
      const { key } = await createAdminApiKey(harness, 'Leaked')

      expect((await publicCall('/get-session', { 'x-api-key': key })).status).toBe(401)
      expect((await publicCall('/api-key/create', { 'x-api-key': key }, { name: 'Child' })).status).toBe(401)
      expect(await harness.db.$count(apikey)).toBe(1)
    })

    it('does not serve the waitlist routes: they live on the admin server', async () => {
      const headers = authHeaders(harness.bearerToken)
      const base = 'http://localhost/v1/admin/waitlist'

      expect((await harness.app.handle(new Request(base, { headers }))).status).toBe(404)
      expect((await harness.app.handle(new Request(`${base}/x/approve`, { method: 'POST', headers }))).status).toBe(404)
    })

    it("can't lift its own expiry, or be renamed or disabled, through the public update", async () => {
      const { id, key } = await createAdminApiKey(harness, 'Leaked')
      const before = await storedKey(id)
      expect(before.expiresAt).not.toBeNull()

      const byKey = await publicCall('/api-key/update', { 'x-api-key': key }, { keyId: id, expiresIn: null })
      expect(byKey.status).toBe(401)
      for (const body of [
        { keyId: id, expiresIn: null },
        { keyId: id, expiresIn: null, configId: 'admin' },
        { keyId: id, name: 'Renamed' },
        { keyId: id, enabled: false },
      ]) {
        expect((await publicCall('/api-key/update', authHeaders(harness.bearerToken), body)).status).toBe(404)
      }

      expect(await storedKey(id)).toEqual(before)
      expect((await call({ 'x-api-key': key })).status).toBe(200)
    })

    it("can't be deleted, read or listed by its owner's session there", async () => {
      const { id } = await createAdminApiKey(harness, 'Leaked')
      const owner = authHeaders(harness.bearerToken)

      expect((await publicCall('/api-key/delete', owner, { keyId: id })).status).toBe(404)
      expect((await publicCall('/api-key/delete', owner, { keyId: id, configId: 'admin' })).status).toBe(404)
      expect((await publicCall(`/api-key/get?id=${id}`, owner)).status).toBe(404)
      expect((await publicCall(`/api-key/get?id=${id}&configId=admin`, owner)).status).toBe(404)
      for (const query of ['', '?configId=admin']) {
        const listed = (await (await publicCall(`/api-key/list${query}`, owner)).json()) as {
          apiKeys: { id: string }[]
        }
        expect(listed.apiKeys.map((listedKey) => listedKey.id)).not.toContain(id)
      }
      expect(await storedKey(id)).toBeDefined()
    })

    // Regression: the public before-hook pins `/api-key/list` to personal keys. Without it, the list
    // treats an undeclared configuration as personal and shows the owner their admin keys.
    it.each([
      ['no configId', ''],
      ['configId=default', '?configId=default'],
      ['configId=admin', '?configId=admin'],
      ['an unknown configId', '?configId=other'],
      ['an empty configId', '?configId='],
      ['configId given twice', '?configId=admin&configId=default'],
      ['an encoded configId', '?configId=%61dmin'],
    ])('keeps admin keys out of the public /api-key/list, with %s', async (_, query) => {
      const { id } = await createAdminApiKey(harness, 'Leaked')
      const personal = await createPersonalApiKey(harness, 'Personal')

      const response = await publicCall(`/api-key/list${query}`, authHeaders(harness.bearerToken))
      expect(response.status).toBe(200)
      const { apiKeys } = (await response.json()) as { apiKeys: { id: string }[] }

      expect(apiKeys.map((key) => key.id)).toEqual([personal.id])
      expect(apiKeys.map((key) => key.id)).not.toContain(id)
    })

    it("still lists and runs the owner's personal keys", async () => {
      const personal = await createPersonalApiKey(harness, 'Personal')
      await createAdminApiKey(harness, 'Admin')

      const listed = (await (await publicCall('/api-key/list', authHeaders(harness.bearerToken))).json()) as {
        apiKeys: { id: string }[]
      }
      expect(listed.apiKeys.map((key) => key.id)).toEqual([personal.id])
      expect((await publicCall('/get-session', { 'x-api-key': personal.key })).status).toBe(200)
    })
  })

  describe('issuing an admin API key', () => {
    beforeEach(() => grantAdmin())

    const issue = async () =>
      call({ Authorization: `Bearer ${await passFor()}` }, '/v1/admin/api-keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Deploy bot' }),
      })

    it('gives it the default expiry under the admin configuration', async () => {
      const { id } = (await (await issue()).json()) as { id: string }

      const [row] = await harness.db.select().from(apikey).where(eq(apikey.id, id))
      expect(row.configId).toBe('admin')
      const lifetime = row.expiresAt!.getTime() - Date.now()
      expect(Math.abs(lifetime - getSettings().apiKeyDefaultExpiresInSeconds * 1000)).toBeLessThan(60_000)
    })

    it('keeps no key whose audit event failed to write', async () => {
      await harness.db.execute(sql`alter table audit_event rename to audit_event_away`)
      try {
        expect((await issue()).status).toBe(500)
      } finally {
        await harness.db.execute(sql`alter table audit_event_away rename to audit_event`)
      }
      expect(await harness.db.$count(apikey)).toBe(0)
    })
  })

  describe('the app-version gate', () => {
    it('answers 426 to an admin request below MIN_APP_VERSION, but not to the health check', async () => {
      await grantAdmin()
      const gated = await createAdminApp({
        database: harness.db,
        logger: { info: () => {} },
        settings: { ...getSettings(), minAppVersion: '99.0.0' },
      })
      const request = async (path: string, headers: Record<string, string> = {}) =>
        gated.handle(
          new Request(`http://localhost${path}`, {
            headers: { Authorization: `Bearer ${await passFor()}`, ...headers },
          }),
        )

      expect((await request('/v1/admin/members')).status).toBe(426)
      expect((await request('/v1/admin/members', { 'x-app-version': '1.0.0' })).status).toBe(426)
      expect((await request('/v1/admin/members', { 'x-app-version': '99.0.0' })).status).toBe(200)
      expect((await request('/v1/health')).status).toBe(200)
    })
  })

  describe('CORS', () => {
    const preflight = (origin: string) =>
      adminApp.handle(
        new Request('http://localhost/v1/admin/members', {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization',
          },
        }),
      )

    it('allows a listed origin, without credentials', async () => {
      const response = await preflight('http://localhost:1420')
      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:1420')
      expect(response.headers.get('access-control-allow-credentials')).not.toBe('true')
    })

    it('allows no other origin', async () => {
      expect((await preflight('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull()
    })

    it('refuses a request from an unlisted browser origin', async () => {
      await grantAdmin()
      const response = await call({ Authorization: `Bearer ${await passFor()}`, origin: 'https://evil.example' })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'ORIGIN_NOT_ALLOWED' })
    })

    it('drops a wildcard and still allows only the exact origins', async () => {
      adminApp = await createAdminApp({
        database: harness.db,
        logger: { info: () => {} },
        settings: { ...getSettings(), corsOrigins: '*,http://localhost:1420' },
      })
      expect((await preflight('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull()
      expect((await preflight('http://localhost:1420')).headers.get('access-control-allow-origin')).toBe(
        'http://localhost:1420',
      )
    })
  })
})
