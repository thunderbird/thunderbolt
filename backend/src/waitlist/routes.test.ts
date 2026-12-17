/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/auth-schema'
import { waitlist } from '@/db/schema'
import { clearSettingsCache } from '@/config/settings'
import { createApp } from '@/index'
import { rateLimits } from '@/db/rate-limit-schema'
import { createTestDb, getSharedIsolatedTestDb } from '@/test-utils/db'
import { createAuth } from '@/auth/auth'
import type { AppLocale } from '@shared/i18n/locales'
import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq } from 'drizzle-orm'

describe('Waitlist API', () => {
  let app: Awaited<ReturnType<typeof createApp>>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let savedWaitlistDomains: string | undefined

  beforeEach(async () => {
    savedWaitlistDomains = process.env.WAITLIST_AUTO_APPROVE_DOMAINS
    process.env.WAITLIST_AUTO_APPROVE_DOMAINS = 'mozilla.org,thunderbird.net,mozilla.ai,mozilla.com'
    clearSettingsCache()
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    app = await createApp({ database: db, otpCooldownMs: 0 })
  })

  afterEach(async () => {
    if (savedWaitlistDomains !== undefined) {
      process.env.WAITLIST_AUTO_APPROVE_DOMAINS = savedWaitlistDomains
    } else {
      delete process.env.WAITLIST_AUTO_APPROVE_DOMAINS
    }
    clearSettingsCache()
    if (cleanup) {
      await cleanup()
    }
  })

  describe('POST /v1/waitlist/join', () => {
    it('should add email to waitlist without exposing pending status', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'test@example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.status).toBeUndefined()
      expect(result.challengeToken).toEqual(expect.any(String))

      // Verify in database
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@example.com'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('pending')
    })

    it('returns the same public shape and reuses tokens for new, pending, approved, and existing users', async () => {
      await db.insert(waitlist).values([
        { id: crypto.randomUUID(), email: 'pending@example.com', status: 'pending' },
        { id: crypto.randomUUID(), email: 'approved@example.com', status: 'approved' },
      ])
      await db.insert(user).values({
        id: crypto.randomUUID(),
        email: 'existing@example.com',
        name: 'Existing',
        emailVerified: true,
      })
      for (const email of ['new@example.com', 'pending@example.com', 'approved@example.com', 'existing@example.com']) {
        const join = () =>
          app.handle(
            new Request('http://localhost/v1/waitlist/join', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email }),
            }),
          )
        const first = await join()
        const repeat = await join()
        expect(first.status).toBe(200)
        expect(repeat.status).toBe(200)
        const result = await first.json()
        expect(result).toEqual({ success: true, challengeToken: expect.any(String) })
        expect(result.challengeToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(await repeat.json()).toEqual(result)
      }
    })

    it('sends a bootstrap admin address a code without touching the waitlist', async () => {
      process.env.BOOTSTRAP_ADMIN_EMAILS = 'Founder@Example.com'
      clearSettingsCache()
      try {
        const response = await app.handle(
          new Request('http://localhost/v1/waitlist/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'founder@example.com' }),
          }),
        )

        expect(response.status).toBe(200)
        expect((await response.json()).challengeToken).toBeString()
        expect(await db.select().from(waitlist).where(eq(waitlist.email, 'founder@example.com'))).toHaveLength(0)
      } finally {
        delete process.env.BOOTSTRAP_ADMIN_EMAILS
        clearSettingsCache()
      }
    })

    it('should normalize email to lowercase', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'TEST@EXAMPLE.COM' }),
        }),
      )

      expect(response.status).toBe(200)

      // Verify email was lowercased in database
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@example.com'))
      expect(entries).toHaveLength(1)
    })

    it('should return success for duplicate email without creating new entry', async () => {
      // First submission
      await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'duplicate@example.com' }),
        }),
      )

      // Second submission with same email
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'duplicate@example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.status).toBeUndefined()
      expect(result.challengeToken).toEqual(expect.any(String))

      // Verify only one entry exists
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'duplicate@example.com'))
      expect(entries).toHaveLength(1)
    })

    it('should return success for duplicate email with different case', async () => {
      // First submission
      await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'case@example.com' }),
        }),
      )

      // Second submission with different case
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'CASE@EXAMPLE.COM' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toEqual(expect.any(String))

      // Verify only one entry exists
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'case@example.com'))
      expect(entries).toHaveLength(1)
    })

    it('puts a removed address back to pending and sends the joined email, not the reminder', async () => {
      await db.insert(waitlist).values({ id: crypto.randomUUID(), email: 'removed@example.com', status: 'removed' })
      const sendJoinedEmail = mock(() => Promise.resolve())
      const sendReminderEmail = mock(() => Promise.resolve())
      const capturing = await createApp({
        database: db,
        otpCooldownMs: 0,
        waitlistEmailService: { sendJoinedEmail, sendReminderEmail },
      })

      const response = await capturing.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'removed@example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const [entry] = await db.select().from(waitlist).where(eq(waitlist.email, 'removed@example.com'))
      expect(entry.status).toBe('pending')
      expect(sendJoinedEmail).toHaveBeenCalledTimes(1)
      expect(sendReminderEmail).not.toHaveBeenCalled()
    })

    it('should reject invalid email format', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'not-an-email' }),
        }),
      )

      expect(response.status).toBe(422)
    })

    it('should reject missing email', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
      )

      expect(response.status).toBe(422)
    })

    it('should return a neutral response for an approved invitation', async () => {
      // Add approved user directly to database
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'approved@example.com',
        status: 'approved',
      })

      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'approved@example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.status).toBeUndefined()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()
    })

    it('should return a neutral response for an existing account', async () => {
      // Add existing user directly to BetterAuth user table
      await db.insert(user).values({
        id: crypto.randomUUID(),
        name: 'Existing User',
        email: 'existing@example.com',
        emailVerified: true,
      })

      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'existing@example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.status).toBeUndefined()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()

      // Verify no waitlist entry was created (user is in user table, not waitlist)
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'existing@example.com'))
      expect(entries).toHaveLength(0)
    })

    it('should auto-approve mozilla.org domain', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'test@mozilla.org' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.status).toBeUndefined()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()

      // Verify in database with approved status
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@mozilla.org'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })

    it('should auto-approve thunderbird.net domain', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'test@thunderbird.net' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()

      // Verify in database with approved status
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@thunderbird.net'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })

    it('should auto-approve with case-insensitive domain matching', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'TEST@MOZILLA.ORG' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()

      // Verify in database with approved status (email normalized to lowercase)
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@mozilla.org'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })

    it('should not auto-approve non-whitelisted domains', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'test@other-domain.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toEqual(expect.any(String))

      // Verify in database with pending status
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@other-domain.com'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('pending')
    })

    it('should not auto-approve similar but different domains', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'test@fake-mozilla.org.evil.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toEqual(expect.any(String))

      // Verify in database with pending status (not auto-approved)
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'test@fake-mozilla.org.evil.com'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('pending')
    })

    it('should upgrade existing pending user with auto-approved domain', async () => {
      // User joined before auto-approval feature was deployed
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'legacy@mozilla.org',
        status: 'pending',
      })

      const response = await app.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'legacy@mozilla.org' }),
        }),
      )

      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.success).toBe(true)
      expect(result.challengeToken).toBeDefined()

      // Verify status was upgraded to approved
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'legacy@mozilla.org'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })
  })

  describe('Email failure handling (via dependency injection)', () => {
    it('should return 500 if joined email fails to send', async () => {
      // Create app with failing email service - no module mocking needed
      const failingEmailService = {
        sendJoinedEmail: () => Promise.reject(new Error('Email service error')),
        sendReminderEmail: () => Promise.resolve(),
      }
      const appWithFailingEmail = await createApp({ database: db, waitlistEmailService: failingEmailService })

      const response = await appWithFailingEmail.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'email-fail@example.com' }),
        }),
      )

      expect(response.status).toBe(500)

      // DB entry should still exist (inserted before email send)
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'email-fail@example.com'))
      expect(entries).toHaveLength(1)
    })

    it('should return 500 if reminder email fails to send', async () => {
      // Add existing pending user
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'pending-user@example.com',
        status: 'pending',
      })

      // Create app with failing reminder email
      const failingEmailService = {
        sendJoinedEmail: () => Promise.resolve(),
        sendReminderEmail: () => Promise.reject(new Error('Email service error')),
      }
      const appWithFailingEmail = await createApp({ database: db, waitlistEmailService: failingEmailService })

      const response = await appWithFailingEmail.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'pending-user@example.com' }),
        }),
      )

      expect(response.status).toBe(500)
    })
  })

  describe('Email language (X-App-Language)', () => {
    const join = async (
      appUnderTest: Awaited<ReturnType<typeof createApp>>,
      email: string,
      language?: string,
    ): Promise<Response> =>
      appUnderTest.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(language ? { 'X-App-Language': language } : {}),
          },
          body: JSON.stringify({ email }),
        }),
      )

    const capturingApp = async () => {
      const sendJoinedEmail = mock((_params: { email: string; locale: AppLocale }) => Promise.resolve())
      const sendReminderEmail = mock((_params: { email: string; locale: AppLocale }) => Promise.resolve())
      const app = await createApp({
        database: db,
        otpCooldownMs: 0,
        waitlistEmailService: { sendJoinedEmail, sendReminderEmail },
      })
      return { app, sendJoinedEmail, sendReminderEmail }
    }

    it("sends the joined email in the requester's language", async () => {
      const { app: capturing, sendJoinedEmail } = await capturingApp()

      await join(capturing, 'joined-de@example.com', 'de')

      expect(sendJoinedEmail).toHaveBeenCalledWith({ email: 'joined-de@example.com', locale: 'de' })
    })

    it('sends the reminder email in the requested language', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'reminder-ja@example.com',
        status: 'pending',
      })
      const { app: capturing, sendReminderEmail } = await capturingApp()

      await join(capturing, 'reminder-ja@example.com', 'ja')

      expect(sendReminderEmail).toHaveBeenCalledWith({ email: 'reminder-ja@example.com', locale: 'ja' })
    })

    it('falls back to English when no language header is sent', async () => {
      const { app: capturing, sendJoinedEmail } = await capturingApp()

      await join(capturing, 'joined-default@example.com')

      expect(sendJoinedEmail).toHaveBeenCalledWith({ email: 'joined-default@example.com', locale: 'en' })
    })

    it('forwards the language to the approved-user magic link', async () => {
      // Regression guard for the server-side hop: `auth.api.sendVerificationOTP`
      // builds its own endpoint context, so unless the route forwards the
      // incoming headers the OTP email silently reverts to English.
      const sendSignInEmail = mock((_params: { email: string; otp: string; verifyUrl: string; locale: AppLocale }) =>
        Promise.resolve(),
      )
      const auth = createAuth(db, { sendSignInEmail })
      const appWithAuth = await createApp({ database: db, otpCooldownMs: 0, auth })

      await join(appWithAuth, 'approved-fr@mozilla.org', 'fr')

      expect(sendSignInEmail).toHaveBeenCalledWith(expect.objectContaining({ locale: 'fr' }))
    })
  })
})

// RateLimiterDrizzle commits its own transactions, which would end the shared createTestDb
// BEGIN and leak rows across files and --rerun-each passes (see test-setup.ts), so this suite
// runs on the shared isolated DB and clears what it writes.
describe('Waitlist API: IP rate limit', () => {
  const rateLimitEnvKeys = [
    'RATE_LIMIT_ENABLED',
    'TRUSTED_PROXY',
    'AUTH_ALLOW_ANONYMOUS',
    'ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX',
  ] as const
  let savedEnv: Partial<Record<string, string>>
  let db: Awaited<ReturnType<typeof getSharedIsolatedTestDb>>['db']

  beforeAll(async () => {
    db = (await getSharedIsolatedTestDb()).db
  })

  beforeEach(async () => {
    savedEnv = Object.fromEntries(rateLimitEnvKeys.map((key) => [key, process.env[key]]))
    await db.delete(rateLimits)
    await db.delete(waitlist)
  })

  afterEach(() => {
    for (const key of rateLimitEnvKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    clearSettingsCache()
  })

  it('keeps waitlist join at 10 per IP per minute when the anonymous sign-in limit is raised', async () => {
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.TRUSTED_PROXY = 'cloudflare'
    process.env.AUTH_ALLOW_ANONYMOUS = 'false'
    process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX = '40'
    clearSettingsCache()
    const limitedApp = await createApp({ database: db, otpCooldownMs: 0 })

    const statuses: number[] = []
    for (let i = 0; i < 11; i++) {
      const response = await limitedApp.handle(
        new Request('http://localhost/v1/waitlist/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.40' },
          body: JSON.stringify({ email: `flood-${i}@example.com` }),
        }),
      )
      statuses.push(response.status)
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200))
    expect(statuses[10]).toBe(429)
  })
})
