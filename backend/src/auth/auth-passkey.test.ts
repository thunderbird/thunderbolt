/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { insertTestUsers } from '@/test-utils/identity'
import { createAuth } from '@/auth/auth'
import { createBetterAuthPlugin, passkeyChallengeHeader } from '@/auth/elysia-plugin'
import { cliRegistrationPendingDeviceId } from '@/dal/sessions'
import { deleteUser } from '@/dal/users'
import { clearSettingsCache } from '@/config/settings'
import { passkey as passkeyTable, session as sessionTable, user as userTable } from '@/db/auth-schema'
import { encryptionMetadataTable } from '@/db/encryption-schema'
import { auditEvent, orgMembership } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { and, eq } from 'drizzle-orm'
import { createHmac } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'

const betterAuthSecret = 'better-auth-secret-12345678901234567890'
const authUrl = 'http://localhost:8000/v1/api/auth'

const signToken = (token: string): string =>
  `${token}.${createHmac('sha256', betterAuthSecret).update(token).digest('base64')}`

// The passkey plugin is operator-gated; enable it for this file.
let savedPasskeyEnabled: string | undefined
beforeAll(() => {
  savedPasskeyEnabled = process.env.PASSKEY_ENABLED
  process.env.PASSKEY_ENABLED = 'true'
  clearSettingsCache()
})
afterAll(() => {
  if (savedPasskeyEnabled === undefined) {
    delete process.env.PASSKEY_ENABLED
  } else {
    process.env.PASSKEY_ENABLED = savedPasskeyEnabled
  }
  clearSettingsCache()
})

describe('passkey rules (one per account, slot-safe delete)', () => {
  let auth: ReturnType<typeof createAuth>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let userId: string
  let token: string

  const authed = (path: string, init: RequestInit = {}, extraHeaders: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${authUrl}${path}`, {
        ...init,
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${signToken(token)}`,
          ...extraHeaders,
        },
      }),
    )

  const insertPasskey = (credentialId: string) =>
    db.insert(passkeyTable).values({
      id: `pk-${userId}`,
      userId,
      publicKey: 'pk',
      credentialID: credentialId,
      counter: 0,
      deviceType: 'multiDevice',
      backedUp: true,
    })

  const insertMetadataWithSlot = (credentialId: string) =>
    db.insert(encryptionMetadataTable).values({
      userId,
      canaryIv: 'iv',
      canaryCtext: 'ctext',
      passkeyCredentialId: credentialId,
      passkeyEcdhPublicKey: 'ecdh',
      passkeyMlkemPublicKey: 'mlkem',
      passkeyWrappedAk: 'wrapped',
      passkeyAttestation: 'att',
      schemeVersion: 2,
    })

  beforeEach(async () => {
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db)
    userId = `passkey-user-${crypto.randomUUID()}`
    token = `passkey-token-${crypto.randomUUID()}`
    const now = new Date()
    await insertTestUsers(db, {
      id: userId,
      name: 'Passkey User',
      email: `${userId}@test.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(sessionTable).values({
      id: `session-${userId}`,
      token,
      userId,
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      createdAt: now,
      updatedAt: now,
    })
  })

  afterEach(async () => {
    await cleanup()
  })

  it('audits a failed passkey sign-in against the user whose passkey it names, and an unknown one against none', async () => {
    await insertPasskey('known-credential')
    const verify = (credentialId: string) =>
      auth.handler(
        new Request(`${authUrl}/passkey/verify-authentication`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            response: { id: credentialId, rawId: credentialId, type: 'public-key', response: {} },
          }),
        }),
      )

    expect((await verify('known-credential')).ok).toBe(false)
    expect((await verify('unknown-credential')).ok).toBe(false)

    const events = await db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.action, 'auth.sign_in'), eq(auditEvent.outcome, 'failure')))
      .orderBy(auditEvent.occurredAt)
    expect(events.map((event) => [event.actorId, (event.metadata as { method: string }).method])).toEqual([
      [userId, 'passkey'],
      [null, 'passkey'],
    ])
  })

  it('lets an account without a passkey start registration', async () => {
    const res = await authed('/passkey/generate-register-options')
    expect(res.status).toBe(200)
  })

  // Better Auth's passkey routes authenticate internally, skipping the identity plugin's
  // session check, so the guard must refuse a member without access itself.
  it('refuses passkey management for a member without access, and writes no passkey', async () => {
    await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))
    expect((await authed('/passkey/generate-register-options')).status).toBe(401)
    expect((await authed('/passkey/list-user-passkeys')).status).toBe(401)
    expect(await db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId))).toHaveLength(0)
  })

  it('still answers 401 to a caller with no session', async () => {
    const res = await auth.handler(new Request(`${authUrl}/passkey/generate-register-options`))
    expect(res.status).toBe(401)
  })

  // The user before-hook runs ahead of the bearer plugin; a bearer-only caller
  // must still be recognised, or these rules silently do nothing.
  it('refuses passkey registration for an anonymous user calling with a bearer token', async () => {
    await db.update(userTable).set({ isAnonymous: true }).where(eq(userTable.id, userId))
    const res = await authed('/passkey/generate-register-options')
    expect(res.status).toBe(403)
  })

  it.each(['cli-0b6e2c4a-1f3d-4c8e-9a7b-2d5f6e8a9c01', cliRegistrationPendingDeviceId])(
    'refuses passkey management from a CLI device-grant session (%s)',
    async (deviceId) => {
      await db.update(sessionTable).set({ deviceId }).where(eq(sessionTable.userId, userId))
      const res = await authed('/passkey/generate-register-options')
      expect(res.status).toBe(403)
    },
  )

  // Better Auth requires a recent sign-in to add a passkey. The client keys its
  // "confirm it's you" step on this code.
  it('refuses registration from a session older than a day with SESSION_NOT_FRESH', async () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000)
    await db.update(sessionTable).set({ createdAt: twoDaysAgo }).where(eq(sessionTable.userId, userId))
    const res = await authed('/passkey/generate-register-options')
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('SESSION_NOT_FRESH')
  })

  it('refuses a second passkey', async () => {
    await insertPasskey(`cred-${userId}`)
    const res = await authed('/passkey/generate-register-options')
    expect(res.status).toBe(409)
  })

  // The registration ceremony can be posted without going through generate-options.
  it('refuses a second passkey at verify-registration too', async () => {
    await insertPasskey(`cred-${userId}`)
    const res = await authed('/passkey/verify-registration', { method: 'POST', body: JSON.stringify({ response: {} }) })
    expect(res.status).toBe(409)
  })

  it('refuses passkey management from an API-key session', async () => {
    const created = await authed('/api-key/create', { method: 'POST', body: '{}' })
    expect(created.status).toBe(200)
    const { key } = (await created.json()) as { key: string }

    const res = await auth.handler(
      new Request(`${authUrl}/passkey/generate-register-options`, { headers: { 'x-api-key': key } }),
    )
    expect(res.status).toBe(403)
    expect((await res.json()).message).toBe('Passkeys need an interactive session')
  })

  // The Apple apps' webview drops the cross-site challenge cookie; the header carries it instead.
  it('finds the challenge from the relayed header when no cookie comes back', async () => {
    const app = new Elysia({ prefix: '/v1' }).use(createBetterAuthPlugin(db).plugin)
    const options = await app.handle(new Request(`${authUrl}/passkey/generate-authenticate-options`))
    const challenge = options.headers.get(passkeyChallengeHeader)
    expect(challenge).toBe(options.headers.getSetCookie()[0].split(';')[0])

    const verify = (headers: Record<string, string>) =>
      app.handle(
        new Request(`${authUrl}/passkey/verify-authentication`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ response: { id: 'unknown-credential' } }),
        }),
      )
    expect(await (await verify({})).json()).toMatchObject({ code: 'CHALLENGE_NOT_FOUND' })
    // Past the challenge lookup, the unknown credential is what fails.
    expect(await (await verify({ [passkeyChallengeHeader]: challenge! })).json()).toMatchObject({
      code: 'PASSKEY_NOT_FOUND',
    })
  })

  it('serves no passkey routes when passkeys are off', async () => {
    process.env.PASSKEY_ENABLED = 'false'
    clearSettingsCache()
    try {
      auth = createAuth(db)
      const res = await authed('/passkey/generate-register-options')
      expect(res.status).toBe(404)
    } finally {
      process.env.PASSKEY_ENABLED = 'true'
      clearSettingsCache()
    }
  })

  it('refuses to delete the passkey while it holds the sync slot', async () => {
    await insertPasskey(`cred-${userId}`)
    await insertMetadataWithSlot(`cred-${userId}`)

    const res = await authed('/passkey/delete-passkey', {
      method: 'POST',
      body: JSON.stringify({ id: `pk-${userId}` }),
    })
    expect(res.status).toBe(409)
    expect(await db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId))).toHaveLength(1)
  })

  // The slot's foreign key must not block the cascade when the account goes.
  it('deletes an account whose passkey holds the sync slot', async () => {
    await insertPasskey(`cred-${userId}`)
    await insertMetadataWithSlot(`cred-${userId}`)

    await deleteUser(db, userId)

    expect(await db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId))).toHaveLength(0)
    expect(
      await db.select().from(encryptionMetadataTable).where(eq(encryptionMetadataTable.userId, userId)),
    ).toHaveLength(0)
  })

  it('deletes a passkey that holds no sync slot', async () => {
    await insertPasskey(`cred-${userId}`)

    const res = await authed('/passkey/delete-passkey', {
      method: 'POST',
      body: JSON.stringify({ id: `pk-${userId}` }),
    })
    expect(res.status).toBe(200)
    expect(await db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId))).toHaveLength(0)
  })
})
