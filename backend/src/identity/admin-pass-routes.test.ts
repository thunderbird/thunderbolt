/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAdminApp } from '@/admin-server'
import { createAuth } from '@/auth/auth'
import { clearSettingsCache, getSettings } from '@/config/settings'
import { auditEvent, orgMembership, session, user } from '@/db/schema'
import { cliRegistrationPendingDeviceId } from '@/dal/sessions'
import { createHttpLoggingMiddleware } from '@/middleware/http-logging'
import { createPersonalApiKey, currentSessionId, harnessUserId } from '@/test-utils/admin-app'
import { grantTestAdmin } from '@/test-utils/identity'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { createSessionCookie } from '@/test-utils/session-cookie'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { adminDenialAuditBudget } from './admin-macro'
import { signAdminPass, verifyAdminPass } from './admin-pass'
import { createAdminPassRoutes } from './admin-pass-routes'

const adminApiUrl = 'http://admin.test/v1'

/** Run the enclosing suite with `ADMIN_API_URL` set to `value`, or unset. */
const withAdminApiUrl = (value: string | undefined) => {
  let saved: string | undefined
  beforeAll(() => {
    saved = process.env.ADMIN_API_URL
    if (value === undefined) {
      delete process.env.ADMIN_API_URL
    } else {
      process.env.ADMIN_API_URL = value
    }
    clearSettingsCache()
  })
  afterAll(() => {
    if (saved === undefined) {
      delete process.env.ADMIN_API_URL
    } else {
      process.env.ADMIN_API_URL = saved
    }
    clearSettingsCache()
  })
}

describe('POST /v1/admin-pass', () => {
  withAdminApiUrl(adminApiUrl)

  let harness: TestAppHandle
  let userId: string

  beforeEach(async () => {
    harness = await createTestApp()
    userId = await harnessUserId(harness)
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const grantAdmin = (id = userId) => grantTestAdmin(harness.db, id)

  const mint = (headers: Record<string, string> = authHeaders(harness.bearerToken), method = 'POST') =>
    harness.app.handle(new Request('http://localhost/v1/admin-pass', { method, headers }))

  const denials = () => harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'admin.access_denied'))

  it('mints an admin a pass for their own session, in the body only, and it works on the admin server', async () => {
    await grantAdmin()

    const response = await mint()
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { pass, expiresAt } = (await response.json()) as { pass: string; expiresAt: string }
    expect(await verifyAdminPass(pass, getSettings())).toEqual({ userId, sessionId: await currentSessionId(harness) })
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now())

    const adminApp = await createAdminApp({ database: harness.db, logger: { info: () => {} } })
    const members = await adminApp.handle(
      new Request('http://localhost/v1/admin/members', { headers: { Authorization: `Bearer ${pass}` } }),
    )
    expect(members.status).toBe(200)
  })

  it('mints for a session cookie, as an SSO web session sends', async () => {
    const cookie = await createSessionCookie(createAuth(harness.db), harness.db)
    const signedIn = await harness.app.handle(
      new Request('http://localhost/v1/api/auth/get-session', { headers: { cookie } }),
    )
    await grantAdmin(((await signedIn.json()) as { user: { id: string } }).user.id)

    const response = await mint({ cookie })
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('takes a listed origin, or none, and refuses any other', async () => {
    await grantAdmin()

    expect((await mint({ ...authHeaders(harness.bearerToken), origin: 'http://localhost:1420' })).status).toBe(200)
    const refused = await mint({ ...authHeaders(harness.bearerToken), origin: 'https://evil.example' })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ code: 'ORIGIN_NOT_ALLOWED' })
  })

  it('refuses a member who is not an admin, and records the denial', async () => {
    const response = await mint()

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    expect(await denials()).toMatchObject([
      { actorId: userId, outcome: 'denied', metadata: { method: 'POST', path: '/v1/admin-pass' } },
    ])
  })

  it("shares the admin server's denial budget", async () => {
    for (let attempt = 0; attempt < adminDenialAuditBudget.max; attempt++) {
      expect((await mint()).status).toBe(403)
    }
    const { pass } = await signAdminPass({ userId, sessionId: await currentSessionId(harness) }, getSettings())
    const adminApp = await createAdminApp({ database: harness.db, logger: { info: () => {} } })
    const refused = await adminApp.handle(
      new Request('http://localhost/v1/admin/members', { headers: { Authorization: `Bearer ${pass}` } }),
    )

    expect(refused.status).toBe(403)
    expect(await denials()).toHaveLength(adminDenialAuditBudget.max)
  })

  it("refuses an API key, even an admin's", async () => {
    await grantAdmin()
    const { key } = await createPersonalApiKey(harness, 'Personal')

    const response = await mint({ 'x-api-key': key })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
    expect((await mint({ ...authHeaders(harness.bearerToken), 'x-api-key': key })).status).toBe(403)
  })

  it("refuses a CLI device grant's session: the admin screens are a browser's", async () => {
    await grantAdmin()
    await harness.db
      .update(session)
      .set({ deviceId: cliRegistrationPendingDeviceId })
      .where(eq(session.token, harness.bearerToken.split('.')[0]))

    const response = await mint()
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'INTERACTIVE_SESSION_REQUIRED' })
  })

  it('cannot turn a CLI grant session into an interactive one through update-session', async () => {
    await grantAdmin()
    const token = harness.bearerToken.split('.')[0]
    await harness.db.update(session).set({ deviceId: cliRegistrationPendingDeviceId }).where(eq(session.token, token))

    await harness.app.handle(
      new Request('http://localhost/v1/api/auth/update-session', {
        method: 'POST',
        headers: { ...authHeaders(harness.bearerToken), 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'x' }),
      }),
    )

    const [row] = await harness.db.select({ deviceId: session.deviceId }).from(session).where(eq(session.token, token))
    expect(row.deviceId).toBe(cliRegistrationPendingDeviceId)
    const response = await mint()
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'INTERACTIVE_SESSION_REQUIRED' })
  })

  it('refuses an anonymous user, and records no denial', async () => {
    await grantAdmin()
    await harness.db.update(user).set({ isAnonymous: true }).where(eq(user.id, userId))

    expect((await mint()).status).toBe(403)
    expect(await denials()).toEqual([])
  })

  it('refuses a blocked admin as signed out', async () => {
    await grantAdmin()
    await harness.db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

    expect((await mint()).status).toBe(401)
  })

  it('refuses a request without a session', async () => {
    const response = await mint({})
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
  })

  it('takes POST only', async () => {
    await grantAdmin()
    expect((await mint(authHeaders(harness.bearerToken), 'GET')).status).toBe(404)
  })

  it('advertises the admin API URL in /v1/config', async () => {
    const config = (await (await harness.app.handle(new Request('http://localhost/v1/config'))).json()) as {
      adminApiUrl: string | null
    }
    expect(config.adminApiUrl).toBe(adminApiUrl)
  })

  it('serves no admin route on the public server', async () => {
    await grantAdmin()
    const routes = harness.app.routes
    expect(routes.filter((route) => route.path.startsWith('/v1/admin/'))).toEqual([])
    expect(
      (
        await harness.app.handle(
          new Request('http://localhost/v1/admin/members', { headers: authHeaders(harness.bearerToken) }),
        )
      ).status,
    ).toBe(404)
  })

  it('takes no pass as a public credential', async () => {
    await grantAdmin()
    const { pass } = (await (await mint()).json()) as { pass: string }
    const asPass = { Authorization: `Bearer ${pass}` }

    const sessionRead = await harness.app.handle(
      new Request('http://localhost/v1/api/auth/get-session', { headers: asPass }),
    )
    expect(await sessionRead.json()).toBeNull()
    expect(
      (await harness.app.handle(new Request('http://localhost/v1/encryption/canary', { headers: asPass }))).status,
    ).toBe(401)
    expect((await mint(asPass)).status).toBe(401)
  })

  it('is rate limited per user, before the admin check', async () => {
    const keys: string[] = []
    const app = new Elysia({ prefix: '/v1' }).use(
      createAdminPassRoutes({
        auth: createAuth(harness.db),
        database: harness.db,
        settings: getSettings(),
        rateLimit: async (key, set) => {
          keys.push(key)
          set.status = 429
          return { error: 'Too many requests. Please try again later.' }
        },
      }),
    )

    const response = await app.handle(
      new Request('http://localhost/v1/admin-pass', { method: 'POST', headers: authHeaders(harness.bearerToken) }),
    )
    expect(response.status).toBe(429)
    expect(keys).toEqual([`user:${userId}`])
    expect(await denials()).toEqual([])
  })

  it('keeps the pass out of every log line', async () => {
    await grantAdmin()
    const lines: string[] = []
    const app = new Elysia({ prefix: '/v1' })
      .use(createHttpLoggingMiddleware({ info: (line: string) => lines.push(line) }))
      .use(createAdminPassRoutes({ auth: createAuth(harness.db), database: harness.db, settings: getSettings() }))

    const response = await app.handle(
      new Request('http://localhost/v1/admin-pass', { method: 'POST', headers: authHeaders(harness.bearerToken) }),
    )
    const { pass } = (await response.json()) as { pass: string }

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('POST /v1/admin-pass')
    expect(lines.filter((line) => line.includes(pass) || line.includes(pass.split('.')[2]))).toEqual([])
  })
})

describe('without ADMIN_API_URL', () => {
  withAdminApiUrl(undefined)

  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createTestApp()
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  it('mints no pass and advertises no admin API', async () => {
    const minted = await harness.app.handle(
      new Request('http://localhost/v1/admin-pass', { method: 'POST', headers: authHeaders(harness.bearerToken) }),
    )
    expect(minted.status).toBe(404)
    const config = (await (await harness.app.handle(new Request('http://localhost/v1/config'))).json()) as {
      adminApiUrl: string | null
    }
    expect(config.adminApiUrl).toBeNull()
  })
})
