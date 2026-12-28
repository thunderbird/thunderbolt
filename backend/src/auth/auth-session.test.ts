/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as settingsModule from '@/config/settings'
import * as schema from '@/db/schema'
import { session, user } from '@/db/auth-schema'
import { betterAuthTestSecret, signTestToken } from '@/test-utils/auth-token'
import { getSharedIsolatedTestDb, type IsolatedTestDb } from '@/test-utils/db'
import { createAuthDouble } from '@/test-utils/mock-auth'
import { addTestMembership } from '@/test-utils/identity'
import { createTestSettings } from '@/test-utils/settings'
import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { createAuth } from './auth'
import {
  createWsSessionGuard,
  defaultWsSessionGuardTiming,
  wsCloseAuthUnavailable,
  wsCloseUnauthorized,
  type WsSessionGuardTiming,
} from './ws-bearer-auth'
import { encodeWsBearer } from '@shared/ws-bearer'

// The cache window is shorter than production's 1 s, so a test can sleep past it, but long enough for a slow runner to
// make its next check inside it. No poll comes due during a test: a test that needs one runs it through `spyOnPolls`.
const guardTiming: WsSessionGuardTiming = { pollMs: 60_000, cacheMs: 400 }
const pastCacheMs = guardTiming.cacheMs + 20

type GuardAuth = Parameters<typeof createWsSessionGuard>[0]
const createFastGuard = (auth: GuardAuth, header: string | null, reject: (code: number, reason: string) => void) =>
  createWsSessionGuard(auth, header, reject, guardTiming)

/** Record the guard groups' poll timers, so a test can run a poll itself. */
const spyOnPolls = () => {
  const spy = spyOn(globalThis, 'setInterval')
  const calls = () =>
    spy.mock.calls
      .map(([poll, delay], index) => ({
        poll: poll as () => void,
        delay,
        handle: spy.mock.results[index].value as ReturnType<typeof setInterval>,
      }))
      .filter(({ delay }) => delay === guardTiming.pollMs)
  return {
    callbacks: () => calls().map(({ poll }) => poll),
    handles: () => calls().map(({ handle }) => handle),
    restore: () => spy.mockRestore(),
  }
}

describe('authoritative session lookup', () => {
  it('keeps the production timing at a 5s poll and a 1s cache', () => {
    expect(defaultWsSessionGuardTiming).toEqual({ pollMs: 5_000, cacheMs: 1_000 })
  })

  const queries: string[] = []
  // The identity plugin's membership check adds its own reads to every non-anonymous lookup;
  // these tests pin the session lookups alone.
  const sessionQueries = () => queries.filter((query) => query.includes('from "session"'))
  let client: IsolatedTestDb['client']
  let db: ReturnType<typeof drizzle<typeof schema>>
  let auth: ReturnType<typeof createAuth>
  let settingsSpy: ReturnType<typeof spyOn<typeof settingsModule, 'getSettings'>>

  beforeAll(async () => {
    client = (await getSharedIsolatedTestDb()).client
    db = drizzle({ client, schema, logger: { logQuery: (query) => queries.push(query) } })
  }, 60_000)

  beforeEach(() => {
    settingsSpy = spyOn(settingsModule, 'getSettings').mockReturnValue(
      createTestSettings({ betterAuthSecret: betterAuthTestSecret, posthogHost: '' }),
    )
    auth = createAuth(db)
  })

  afterEach(() => settingsSpy.mockRestore())

  /** Seed a fresh session with the same signed credential accepted by cookies and bearer auth. */
  const seedSession = async () => {
    const userId = crypto.randomUUID()
    const sessionId = crypto.randomUUID()
    const deviceId = crypto.randomUUID()
    const token = crypto.randomUUID()
    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Session owner',
      emailVerified: true,
      isNew: false,
      isAnonymous: true,
    })
    // Most cases flip the user to non-anonymous, which makes them need a membership.
    await addTestMembership(db, userId)
    await db.insert(session).values({
      id: sessionId,
      userId,
      deviceId,
      token,
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    })
    return { userId, sessionId, deviceId, token: signTestToken(token) }
  }

  it('rechecks a live bearer against the database after revocation', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const closes: number[] = []
    const guard = createFastGuard(auth, `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`, (code) =>
      closes.push(code),
    )
    try {
      expect(await guard.check()).toBe(true)
      await db.delete(session).where(eq(session.id, seeded.sessionId))
      await Bun.sleep(pastCacheMs)
      expect(await guard.check()).toBe(false)
      expect(closes).toEqual([wsCloseUnauthorized])
    } finally {
      guard.stop()
    }
  })

  it('does not extend a session when a live socket checks near the refresh threshold', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
    await db.update(session).set({ expiresAt }).where(eq(session.id, seeded.sessionId))
    const guard = createFastGuard(auth, `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`, () => {})
    try {
      expect(await guard.check()).toBe(true)
      expect(await guard.check()).toBe(true)
      const [stored] = await db
        .select({ expiresAt: session.expiresAt })
        .from(session)
        .where(eq(session.id, seeded.sessionId))
      expect(stored.expiresAt).toEqual(expiresAt)
    } finally {
      guard.stop()
    }
  })

  it('reads each handshake freshly while sharing frame validation across sockets with one bearer', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const header = `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`
    const first = createFastGuard(auth, header, () => {})
    const second = createFastGuard(auth, header, () => {})
    try {
      queries.length = 0
      const opened = await Promise.all([first.authorize(), second.authorize()])
      expect(opened.map((result) => result.ok)).toEqual([true, true])
      expect(sessionQueries()).toHaveLength(2)
      expect(
        (await Promise.all(Array.from({ length: 100 }, (_, index) => (index % 2 ? first : second).check()))).every(
          Boolean,
        ),
      ).toBe(true)
      expect(sessionQueries()).toHaveLength(2)
    } finally {
      first.stop()
      second.stop()
    }
  })

  it('rejects a new handshake immediately after revocation and closes the existing socket', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const header = `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`
    const closes: number[] = []
    const first = createFastGuard(auth, header, (code) => closes.push(code))
    const second = createFastGuard(auth, header, () => {})
    try {
      expect(await first.authorize()).toMatchObject({ ok: true })
      await db.delete(session).where(eq(session.id, seeded.sessionId))
      expect(await second.authorize()).toMatchObject({ ok: false, closeCode: wsCloseUnauthorized })
      expect(closes).toEqual([wsCloseUnauthorized])
    } finally {
      first.stop()
      second.stop()
    }
  })

  it('does not inherit a session read that began before revocation or revive a denied group', async () => {
    const gate = Promise.withResolvers<void>()
    const calls: number[] = []
    let revoked = false
    const fakeAuth = createAuthDouble(async () => {
      calls.push(Date.now())
      if (calls.length === 2) {
        await gate.promise
        return { user: { id: 'test-user', isAnonymous: false }, session: {} }
      }
      return revoked ? null : { user: { id: 'test-user', isAnonymous: false }, session: {} }
    })
    const header = `thunderbolt.bearer.${encodeWsBearer('test-token')}`
    const closes: number[] = []
    const first = createFastGuard(fakeAuth, header, (code) => closes.push(code))
    try {
      expect(await first.authorize()).toMatchObject({ ok: true })
      await Bun.sleep(pastCacheMs)
      const pendingFrame = first.check()
      revoked = true
      const second = createFastGuard(fakeAuth, header, () => {})
      try {
        const handshake = second.authorize()
        await Promise.resolve()
        expect(calls).toHaveLength(3) // The new handshake started its own read while the old one is pending.
        expect(await handshake).toMatchObject({ ok: false, closeCode: wsCloseUnauthorized })
        gate.resolve()
        expect(await pendingFrame).toBe(false)
        expect(closes).toEqual([wsCloseUnauthorized])
        expect(calls).toHaveLength(3)
      } finally {
        second.stop()
      }
    } finally {
      gate.resolve()
      first.stop()
    }
  })

  it('forces a fresh poll after cached success, closes both sockets, and leaves another bearer live', async () => {
    const revoked = await seedSession()
    const live = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, revoked.userId))
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, live.userId))
    const header = `thunderbolt.bearer.${encodeWsBearer(revoked.token)}`
    const closes: number[] = []
    const polls = spyOnPolls()
    const first = createFastGuard(auth, header, (code) => closes.push(code))
    const second = createFastGuard(auth, header, (code) => closes.push(code))
    const other = createFastGuard(auth, `thunderbolt.bearer.${encodeWsBearer(live.token)}`, () => {})
    try {
      expect(polls.callbacks()).toHaveLength(2) // One poll per bearer, at pollMs.
      expect(await first.authorize()).toMatchObject({ ok: true })
      expect(await second.authorize()).toMatchObject({ ok: true })
      expect(await other.authorize()).toMatchObject({ ok: true })
      await Bun.sleep(pastCacheMs)
      expect(await first.check()).toBe(true) // Refresh the cache just before the poll.
      await db.delete(session).where(eq(session.id, revoked.sessionId))
      expect(await first.check()).toBe(true) // The short success window is intentional.
      polls.callbacks()[0]()
      const deadline = Date.now() + 1_000
      while (closes.length < 2 && Date.now() < deadline) {
        await Bun.sleep(5)
      }
      expect(closes).toEqual([wsCloseUnauthorized, wsCloseUnauthorized])
      expect(await other.check()).toBe(true)
    } finally {
      polls.restore()
      first.stop()
      second.stop()
      other.stop()
    }
  })

  it('polls again when an inbound lookup was already in flight at the timer tick', async () => {
    const gate = Promise.withResolvers<void>()
    const calls: number[] = []
    let revoked = false
    const fakeAuth = createAuthDouble(async () => {
      calls.push(Date.now())
      if (calls.length === 2) {
        await gate.promise
        return { user: { id: 'test-user', isAnonymous: false }, session: {} }
      }
      return revoked ? null : { user: { id: 'test-user', isAnonymous: false }, session: {} }
    })
    const closes: number[] = []
    const polls = spyOnPolls()
    const guard = createFastGuard(fakeAuth, `thunderbolt.bearer.${encodeWsBearer('test-token')}`, (code) =>
      closes.push(code),
    )
    try {
      expect(await guard.authorize()).toMatchObject({ ok: true })
      await Bun.sleep(pastCacheMs)
      const frameCheck = guard.check()
      polls.callbacks()[0]()
      revoked = true
      gate.resolve()
      await frameCheck
      const deadline = Date.now() + 1_000
      while (closes.length === 0 && Date.now() < deadline) {
        await Bun.sleep(5)
      }
      expect(calls).toHaveLength(3)
      expect(closes).toEqual([wsCloseUnauthorized])
    } finally {
      polls.restore()
      gate.resolve()
      guard.stop()
    }
  })

  it('removes the last socket guard so a later socket cannot reuse its cached result', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const header = `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`
    const polls = spyOnPolls()
    const clearSpy = spyOn(globalThis, 'clearInterval')
    try {
      const first = createFastGuard(auth, header, () => {})
      expect(await first.authorize()).toMatchObject({ ok: true })
      first.stop()
      await db.delete(session).where(eq(session.id, seeded.sessionId))
      const later = createFastGuard(auth, header, () => {})
      try {
        expect(await later.authorize()).toMatchObject({ ok: false, closeCode: wsCloseUnauthorized })
      } finally {
        later.stop()
      }
      const handles = polls.handles()
      expect(handles).toHaveLength(2)
      const cleared = clearSpy.mock.calls.map(([handle]) => handle)
      for (const handle of handles) {
        expect(cleared).toContain(handle) // Neither stopped guard keeps polling.
      }
    } finally {
      clearSpy.mockRestore()
      polls.restore()
    }
  })

  it('keeps live sockets open when a new handshake cannot reach the database', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const header = `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`
    const closes: number[] = []
    const first = createFastGuard(auth, header, (code) => closes.push(code))
    const second = createFastGuard(auth, header, (code) => closes.push(code))
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
    const querySpy = spyOn(client, 'query')
    try {
      expect(await first.authorize()).toMatchObject({ ok: true })
      querySpy.mockRejectedValueOnce(new Error('connection refused'))
      expect(await second.authorize()).toMatchObject({ ok: false, closeCode: wsCloseAuthUnavailable })
      expect(closes).toEqual([])
      expect(await first.check()).toBe(true)
    } finally {
      querySpy.mockRestore()
      consoleSpy.mockRestore()
      first.stop()
      second.stop()
    }
  })

  it('keeps the last result while a session read fails, then still closes on revocation', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const closes: number[] = []
    const guard = createFastGuard(auth, `thunderbolt.bearer.${encodeWsBearer(seeded.token)}`, (code) =>
      closes.push(code),
    )
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => {})
    const querySpy = spyOn(client, 'query')
    try {
      expect(await guard.authorize()).toMatchObject({ ok: true })
      await Bun.sleep(pastCacheMs)
      querySpy.mockRejectedValueOnce(new Error('connection refused'))
      expect(await guard.check()).toBe(true)
      expect(closes).toEqual([])
      await db.delete(session).where(eq(session.id, seeded.sessionId))
      await Bun.sleep(pastCacheMs)
      expect(await guard.check()).toBe(false)
      expect(closes).toEqual([wsCloseUnauthorized])
    } finally {
      querySpy.mockRestore()
      consoleSpy.mockRestore()
      guard.stop()
    }
  })

  it('shares one group across the encodings Better Auth accepts for the same bearer', async () => {
    const seeded = await seedSession()
    await db.update(user).set({ isAnonymous: false }).where(eq(user.id, seeded.userId))
    const headerFor = (token: string) => `thunderbolt.bearer.${encodeWsBearer(token)}`
    const percentEncodedFirstChar = `%${seeded.token.charCodeAt(0).toString(16)}${seeded.token.slice(1)}`
    const first = createFastGuard(auth, headerFor(seeded.token), () => {})
    const variants = [` ${seeded.token}`, `\t${seeded.token}`, `${seeded.token} `, percentEncodedFirstChar].map(
      (token) => createFastGuard(auth, headerFor(token), () => {}),
    )
    try {
      expect(await first.authorize()).toMatchObject({ ok: true })
      queries.length = 0
      expect(await Promise.all(variants.map((guard) => guard.check()))).toEqual([true, true, true, true])
      expect(queries).toHaveLength(0) // Every variant reuses the first socket's group instead of polling on its own.
    } finally {
      first.stop()
      for (const guard of variants) {
        guard.stop()
      }
    }
  })

  for (const transport of ['cookie', 'bearer'] as const) {
    const headersFor = (token: string) =>
      new Headers(
        transport === 'cookie'
          ? { cookie: `better-auth.session_token=${encodeURIComponent(token)}` }
          : { authorization: `Bearer ${token}` },
      )

    it(`loads the session and its current user in one query with ${transport} auth`, async () => {
      const seeded = await seedSession()
      const headers = headersFor(seeded.token)
      queries.length = 0

      const result = await auth.api.getSession({ headers })

      expect(result?.user).toMatchObject({
        id: seeded.userId,
        name: 'Session owner',
        emailVerified: true,
        isNew: false,
        isAnonymous: true,
      })
      expect(result?.session).toMatchObject({ id: seeded.sessionId, deviceId: seeded.deviceId })
      expect(result?.session.expiresAt).toBeInstanceOf(Date)
      expect(queries).toHaveLength(1)

      // A second request must see changed account data, not a cached joined result.
      await db.update(user).set({ name: 'Updated owner', isAnonymous: false }).where(eq(user.id, seeded.userId))
      queries.length = 0
      const refreshed = await auth.api.getSession({ headers })
      expect(refreshed?.user).toMatchObject({ name: 'Updated owner', isAnonymous: false })
      expect(sessionQueries()).toHaveLength(1)
    })

    it(`rejects a session as soon as it expires with ${transport} auth`, async () => {
      const seeded = await seedSession()
      const headers = headersFor(seeded.token)
      expect((await auth.api.getSession({ headers }))?.user.id).toBe(seeded.userId)

      await db
        .update(session)
        .set({ expiresAt: new Date(0) })
        .where(eq(session.id, seeded.sessionId))

      expect(await auth.api.getSession({ headers })).toBeNull()
    })

    it(`rejects a revoked session with ${transport} auth`, async () => {
      const seeded = await seedSession()
      const headers = headersFor(seeded.token)
      expect((await auth.api.getSession({ headers }))?.user.id).toBe(seeded.userId)

      await db.delete(session).where(eq(session.id, seeded.sessionId))

      expect(await auth.api.getSession({ headers })).toBeNull()
    })

    it(`rejects a deleted account with ${transport} auth`, async () => {
      const seeded = await seedSession()
      const headers = headersFor(seeded.token)
      expect((await auth.api.getSession({ headers }))?.user.id).toBe(seeded.userId)

      await db.delete(user).where(eq(user.id, seeded.userId))

      expect(await auth.api.getSession({ headers })).toBeNull()
    })
  }
})
