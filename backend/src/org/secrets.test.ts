/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { orgSecret, user } from '@/db/schema'
import { createAdminRoutes } from '@/identity/admin-macro'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { createTestDb } from '@/test-utils/db'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { isSealed } from '@/lib/secret-box'
import { eq, sql } from 'drizzle-orm'
import { t } from 'elysia'
import {
  importOrgSecret,
  deleteOrgSecret,
  lastFour,
  OrgSecretNotFoundError,
  orgSecretMaxLength,
  OrgSecretUrlMismatchError,
  putOrgSecret,
  readOrgSecretForUrl,
  sanitizeOrgSecretRequestError,
  toOrgSecretView,
} from './secrets'

const key = 'sk-test-0123456789abcd'
const url = 'https://api.openai.com/v1'

/** What a call threw, or null. */
const thrown = async (call: () => Promise<unknown>) => {
  try {
    await call()
    return null
  } catch (error) {
    return error
  }
}

describe('org secrets', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let consoleSpies: ConsoleSpies

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    const now = new Date()
    await db.insert(user).values({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    consoleSpies = setupConsoleSpy()
  })

  afterEach(async () => {
    const logged = [consoleSpies.log, consoleSpies.info, consoleSpies.warn, consoleSpies.error].map(
      (spy) => spy.mock.calls.length,
    )
    consoleSpies.restore()
    await cleanup()
    expect(logged).toEqual([0, 0, 0, 0])
  })

  it('stores a trimmed key with its last 4 and its URL as entered, replaces it in place, then hard-deletes it', async () => {
    const id = await putOrgSecret(db, { secretId: null, value: `  ${key}\n`, url: `${url}/`, actorId: 'admin-1' })
    expect(await db.select().from(orgSecret)).toMatchObject([{ id, value: key, last4: 'abcd', boundUrl: `${url}/` }])

    const replaced = await putOrgSecret(db, { secretId: id, value: 'sk-test-replaced-wxyz', url, actorId: 'admin-1' })
    expect(replaced).toBe(id)
    expect(await db.select().from(orgSecret)).toMatchObject([
      { id, value: 'sk-test-replaced-wxyz', last4: 'wxyz', boundUrl: url },
    ])

    await deleteOrgSecret(db, id)
    expect(await db.select().from(orgSecret)).toEqual([])
  })

  it('stores the key sealed, never in the clear', async () => {
    const id = await putOrgSecret(db, { secretId: null, value: key, url, actorId: 'admin-1' })
    const [raw] = await db
      .select({ value: sql<string>`${orgSecret.value}` })
      .from(orgSecret)
      .where(eq(orgSecret.id, id))
    expect(isSealed(raw.value)).toBe(true)
    expect(raw.value).not.toContain(key)
  })

  it('refuses to replace a key whose row is gone', async () => {
    const error = await thrown(() => putOrgSecret(db, { secretId: 'gone', value: key, url, actorId: 'admin-1' }))
    expect(error).toBeInstanceOf(OrgSecretNotFoundError)
    expect(await db.select().from(orgSecret)).toEqual([])
  })

  it('refuses a short key, or one with spaces, control or non-ASCII characters, with a 422 that never quotes it', async () => {
    for (const value of [
      'sk-tes',
      'sk-test-1234567',
      `sk-${'a'.repeat(orgSecretMaxLength)}`,
      'sk-test with-space',
      'sk-test\u0000null-byte',
      'sk-test\r\nX-Injected: 1',
      'sk-test-ключ-1234',
    ]) {
      const error = await thrown(() => putOrgSecret(db, { secretId: null, value, url, actorId: 'admin-1' }))
      expect(error).toMatchObject({ statusCode: 422, body: { code: 'ORG_SECRET_INVALID' } })
      expect(JSON.stringify(error)).not.toContain(value.trim())
      expect((error as Error).message).not.toContain(value.trim())
    }
    expect(await db.select().from(orgSecret)).toEqual([])
  })

  it('reads the key only for the URL it is bound to', async () => {
    const id = await putOrgSecret(db, { secretId: null, value: key, url, actorId: 'admin-1' })
    expect(await readOrgSecretForUrl(db, id, url)).toBe(key)
    expect(await readOrgSecretForUrl(db, id, `${url}/`)).toBe(key)

    for (const other of ['https://attacker.example.com/v1', `${url}?redirect=x`, 'not a url']) {
      const error = await thrown(() => readOrgSecretForUrl(db, id, other))
      expect(error).toBeInstanceOf(OrgSecretUrlMismatchError)
      expect(JSON.stringify(error)).not.toContain(key)
      expect((error as Error).message).not.toContain(key)
      expect((error as Error).message).not.toContain('attacker')
      expect((error as Error).message).not.toContain('openai')
    }
  })

  it('throws when the key is gone', async () => {
    expect(await thrown(() => readOrgSecretForUrl(db, 'missing', url))).toBeInstanceOf(OrgSecretNotFoundError)
  })

  it('shows set and the last 4, never a value', () => {
    expect(toOrgSecretView(null)).toEqual({ set: false })
    const stored: { last4: string; value: string } = { last4: 'abcd', value: key }
    const view = toOrgSecretView(stored)
    expect(view).toEqual({ set: true, last4: 'abcd' })
    expect(Object.keys(view)).not.toContain('value')
  })

  it('shows only that a key is set when it is too short for its last 4 to show', async () => {
    const secretId = await db.transaction((tx) => importOrgSecret(tx, { value: 'short-key01', url }))
    const [stored] = await db.select().from(orgSecret).where(eq(orgSecret.id, secretId))
    expect(toOrgSecretView(stored)).toEqual({ set: true, last4: null })
    expect(lastFour('short-key012')).toBe('y012')
  })

  it('reads a key bound to a plain-http URL by its exact parse, and refuses any other URL', async () => {
    const plainUrl = 'http://llm.internal:8080/'
    const secretId = await db.transaction((tx) => importOrgSecret(tx, { value: 'short1', url: plainUrl }))
    expect(await readOrgSecretForUrl(db, secretId, plainUrl)).toBe('short1')
    // The same URL without its trailing slash parses to the stored string.
    expect(await readOrgSecretForUrl(db, secretId, 'http://llm.internal:8080')).toBe('short1')
    expect(await thrown(() => readOrgSecretForUrl(db, secretId, 'http://llm.internal:9090/'))).toBeInstanceOf(
      OrgSecretUrlMismatchError,
    )
  })
})

describe('sanitizeOrgSecretRequestError on an admin route group', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let consoleSpies: ConsoleSpies
  let app: { handle: (request: Request) => Promise<Response> }

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    consoleSpies = setupConsoleSpy()
    app = createAdminRoutes('test-key-routes', createAuth(db), db, sanitizeOrgSecretRequestError).post(
      '/keys',
      ({ body }) => ({ length: body.apiKey.length }),
      { body: t.Object({ apiKey: t.String({ maxLength: 10 }) }) },
    )
  })

  afterEach(async () => {
    const logged = consoleSpies.error.mock.calls.flat().map(String).join(' ')
    consoleSpies.restore()
    await cleanup()
    expect(logged).not.toContain('sk_test')
    expect(logged).not.toContain(key)
  })

  const send = (body: string) =>
    app.handle(
      new Request('http://localhost/keys', { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
    )

  it('answers a body that fails validation with a bare 422 that never echoes the key', async () => {
    const response = await send(JSON.stringify({ apiKey: key }))
    expect(response.status).toBe(422)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ code: 'ORG_INVALID_REQUEST' })
    expect(text).not.toContain(key)
  })

  it('answers a body that does not parse with the same 422, and logs nothing of it', async () => {
    // An unquoted token: the JSON parser's own error message quotes it.
    const response = await send('{"apiKey": sk_test_ABCDEF123456}')
    expect(response.status).toBe(422)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ code: 'ORG_INVALID_REQUEST' })
    expect(text).not.toContain('sk_test')
    expect(consoleSpies.error).not.toHaveBeenCalled()
  })
})
