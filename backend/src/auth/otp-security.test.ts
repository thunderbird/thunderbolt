/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearSettingsCache } from '@/config/settings'
import { user, verification } from '@/db/auth-schema'
import { otpChallenge } from '@/db/schema'
import { waitlist } from '@/db/schema'
import { challengeTokenHeader, testSignInOtp } from '@/auth/otp-constants'
import { createAuth, signInOtpOptions } from '@/auth/auth'
import { createApp } from '@/index'
import { createTestDb } from '@/test-utils/db'
import { createOtpGenerator } from '@/test-utils/otp-generator'
import { createTestChallenge } from '@/test-utils/otp-challenge'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

const mockSendSignInEmail = mock(() => Promise.resolve())
const mockSendWaitlistNotReadyEmail = mock(() => Promise.resolve())
const mockSendWaitlistJoinedEmail = mock(() => Promise.resolve())
const emailDeps = {
  sendSignInEmail: mockSendSignInEmail,
  sendWaitlistNotReadyEmail: mockSendWaitlistNotReadyEmail,
  sendWaitlistJoinedEmail: mockSendWaitlistJoinedEmail,
}
const waitlistEmailService = {
  sendJoinedEmail: mockSendWaitlistJoinedEmail,
  sendReminderEmail: () => Promise.resolve(),
}

describe('sign-in OTP options', () => {
  it('prefers an injected generator over the fixed test code', () => {
    const generateSignInOtp = createOtpGenerator()
    expect(signInOtpOptions({ generateSignInOtp, nodeEnv: 'test' }).generateOTP?.()).toBe('00000001')
  })

  it('uses the fixed code in tests without an injected generator', () => {
    expect(signInOtpOptions({ nodeEnv: 'test' }).generateOTP?.()).toBe(testSignInOtp)
  })

  it.each(['production', 'development', '', undefined])('does not install a generator in %s', (nodeEnv) => {
    expect(signInOtpOptions({ nodeEnv })).not.toHaveProperty('generateOTP')
  })
})

describe('OTP Security Hardening', () => {
  let auth: ReturnType<typeof createAuth>
  let app: Awaited<ReturnType<typeof createApp>>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  /** Insert an existing BetterAuth user */
  const insertExistingUser = async (email: string) => {
    await db.insert(user).values({
      id: crypto.randomUUID(),
      email,
      name: 'Test User',
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  }

  /** Insert an approved waitlist entry */
  const insertApprovedWaitlist = async (email: string) => {
    await db.insert(waitlist).values({
      id: crypto.randomUUID(),
      email,
      status: 'approved',
    })
  }

  /** POST to waitlist/join via HTTP */
  const postWaitlistJoin = (email: string, appInstance = app) =>
    appInstance.handle(
      new Request('http://localhost/v1/waitlist/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      }),
    )

  /** Create a challenge token and send OTP via auth.api (for unit-level tests) */
  const sendOtpWithChallenge = async (email: string) => {
    const challengeToken = await createTestChallenge(db, email)
    await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } })
    const call = mockSendSignInEmail.mock.calls.at(-1) as unknown as [{ otp: string }]
    return { otp: call[0].otp, challengeToken }
  }

  /** Call signInEmailOTP via auth.api with a challenge token header */
  const signInWithChallenge = (email: string, otp: string, challengeToken: string) =>
    auth.api.signInEmailOTP({
      body: { email, otp },
      headers: new Headers({ [challengeTokenHeader]: challengeToken }),
    })

  beforeEach(async () => {
    mockSendSignInEmail.mockClear()
    mockSendWaitlistNotReadyEmail.mockClear()
    mockSendWaitlistJoinedEmail.mockClear()

    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db, emailDeps)
    app = await createApp({ database: db, auth, waitlistEmailService, otpCooldownMs: 0 })
  })

  afterEach(async () => {
    delete process.env.WAITLIST_AUTO_APPROVE_DOMAINS
    clearSettingsCache()
    if (cleanup) {
      await cleanup()
    }
  })

  // ---------------------------------------------------------------------------
  // Measure 1: 8-digit OTP
  // ---------------------------------------------------------------------------
  describe('Measure 1: 8-digit OTP', () => {
    it('emails the fixed test code for an HTTP sign-in request', async () => {
      const email = 'fixed-test-otp@example.com'
      await insertApprovedWaitlist(email)
      const captureEmail = mock((_args: { otp: string }) => Promise.resolve())
      const testAuth = createAuth(db, { ...emailDeps, sendSignInEmail: captureEmail })
      const testApp = await createApp({ database: db, auth: testAuth, waitlistEmailService, otpCooldownMs: 0 })

      const response = await postWaitlistJoin(email, testApp)

      expect(response.status).toBe(200)
      expect(captureEmail.mock.calls.at(-1)?.[0].otp).toBe(testSignInOtp)
    })

    it('should generate an OTP that is exactly 8 digits', async () => {
      await insertApprovedWaitlist('otp-len@example.com')
      await auth.api.sendVerificationOTP({ body: { email: 'otp-len@example.com', type: 'sign-in' } })
      const call = mockSendSignInEmail.mock.calls.at(-1) as unknown as [{ otp: string }]
      expect(call[0].otp).toMatch(/^\d{8}$/)
    })

    it('should reject a 6-digit code even if numerically plausible', async () => {
      const email = 'otp-length@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { challengeToken } = await sendOtpWithChallenge(email)

      let threw = false
      try {
        await signInWithChallenge(email, '123456', challengeToken)
      } catch {
        threw = true
      }
      expect(threw).toBe(true)
    })

    it('should accept a valid 8-digit OTP', async () => {
      const email = 'otp-valid@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { otp, challengeToken } = await sendOtpWithChallenge(email)

      expect(otp).toHaveLength(8)

      const result = await signInWithChallenge(email, otp, challengeToken)
      expect(result.user).toBeDefined()
    })
  })

  // ---------------------------------------------------------------------------
  // Measure 2: 3-attempt invalidation
  // ---------------------------------------------------------------------------
  describe('Measure 2: 3-attempt invalidation', () => {
    it('should delete OTP record after attempts are exhausted', async () => {
      const email = 'attempts-delete@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { challengeToken } = await sendOtpWithChallenge(email)

      const before = await db
        .select()
        .from(verification)
        .where(like(verification.identifier, `%${email}%`))
      expect(before.length).toBeGreaterThan(0)

      for (let i = 0; i < 3; i++) {
        try {
          await signInWithChallenge(email, '00000000', challengeToken)
        } catch {
          // Expected: INVALID_OTP
        }
      }

      // 4th attempt triggers deletion (counter >= allowedAttempts)
      try {
        await signInWithChallenge(email, '00000000', challengeToken)
      } catch {
        // Expected: TOO_MANY_ATTEMPTS
      }

      const after = await db
        .select()
        .from(verification)
        .where(like(verification.identifier, `%${email}%`))
      expect(after).toHaveLength(0)
    })

    it('should return error on 4th guess after lockout', async () => {
      const email = 'attempts-4th@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { challengeToken } = await sendOtpWithChallenge(email)

      for (let i = 0; i < 3; i++) {
        try {
          await signInWithChallenge(email, '00000000', challengeToken)
        } catch {
          // Expected
        }
      }
      try {
        await signInWithChallenge(email, '00000000', challengeToken)
        expect(true).toBe(false) // Should not reach here
      } catch (err: unknown) {
        // After deletion, we get INVALID_OTP, TOO_MANY_ATTEMPTS, or UNAUTHORIZED (challenge consumed)
        expect(err).toBeDefined()
      }
    })

    it('should reject an exhausted code and allow sign-in after requesting another', async () => {
      auth = createAuth(db, { ...emailDeps, generateSignInOtp: createOtpGenerator() })
      const email = 'attempts-regen@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { otp, challengeToken } = await sendOtpWithChallenge(email)

      for (let i = 0; i < 3; i++) {
        await expect(signInWithChallenge(email, '00000000', challengeToken)).rejects.toMatchObject({
          body: { code: 'INVALID_OTP' },
        })
      }
      await expect(signInWithChallenge(email, otp, challengeToken)).rejects.toMatchObject({
        body: { code: 'TOO_MANY_ATTEMPTS' },
      })
      await expect(signInWithChallenge(email, otp, challengeToken)).rejects.toMatchObject({
        body: { code: 'INVALID_OTP' },
      })

      const { otp: newOtp, challengeToken: newToken } = await sendOtpWithChallenge(email)
      expect(newOtp).not.toBe(otp)
      await expect(signInWithChallenge(email, otp, newToken)).rejects.toMatchObject({
        body: { code: 'INVALID_OTP' },
      })
      const result = await signInWithChallenge(email, newOtp, newToken)
      expect(result.user).toBeDefined()
    })
  })

  // ---------------------------------------------------------------------------
  // Measure 3: 15s cooldown between code requests
  // ---------------------------------------------------------------------------
  describe('Measure 3: 15s cooldown', () => {
    it('should reject second /waitlist/join for same email within cooldown', async () => {
      const cooldownApp = await createApp({ database: db, auth, waitlistEmailService, otpCooldownMs: 15_000 })
      await insertApprovedWaitlist('cooldown@example.com')

      const first = await postWaitlistJoin('cooldown@example.com', cooldownApp)
      expect(first.status).toBe(200)

      const second = await postWaitlistJoin('cooldown@example.com', cooldownApp)
      expect(second.status).toBe(429)
    })

    it('should succeed after cooldown expires', async () => {
      const shortCooldownApp = await createApp({ database: db, auth, waitlistEmailService, otpCooldownMs: 1 })
      await insertApprovedWaitlist('cooldown-expire@example.com')

      const first = await postWaitlistJoin('cooldown-expire@example.com', shortCooldownApp)
      expect(first.status).toBe(200)

      await new Promise((r) => setTimeout(r, 5))

      const second = await postWaitlistJoin('cooldown-expire@example.com', shortCooldownApp)
      expect(second.status).toBe(200)
    })

    it('should block concurrent requests for same email (race condition defense)', async () => {
      const cooldownApp = await createApp({ database: db, auth, waitlistEmailService, otpCooldownMs: 15_000 })
      await insertApprovedWaitlist('race@example.com')

      // Fire two requests concurrently for the same email
      const [first, second] = await Promise.all([
        postWaitlistJoin('race@example.com', cooldownApp),
        postWaitlistJoin('race@example.com', cooldownApp),
      ])

      const statuses = [first.status, second.status].sort()
      // One should succeed (200) and one should be rate-limited (429)
      expect(statuses).toEqual([200, 429])
    })

    it('should not block different emails during cooldown', async () => {
      const cooldownApp = await createApp({ database: db, auth, waitlistEmailService, otpCooldownMs: 15_000 })
      await insertApprovedWaitlist('email-a@example.com')
      await insertApprovedWaitlist('email-b@example.com')

      const first = await postWaitlistJoin('email-a@example.com', cooldownApp)
      expect(first.status).toBe(200)

      const second = await postWaitlistJoin('email-b@example.com', cooldownApp)
      expect(second.status).toBe(200)
    })
  })

  // ---------------------------------------------------------------------------
  // Measure 4: Session binding (challenge token)
  // ---------------------------------------------------------------------------
  describe('Measure 4: Session binding', () => {
    it('should return challengeToken in /waitlist/join response for approved user', async () => {
      await insertApprovedWaitlist('challenge@example.com')

      const response = await postWaitlistJoin('challenge@example.com')
      expect(response.status).toBe(200)

      const body = await response.json()
      expect(body.success).toBe(true)
      expect(body.challengeToken).toBeDefined()
      expect(typeof body.challengeToken).toBe('string')
      expect(body.challengeToken.length).toBeGreaterThan(0)
    })

    it('returns the same response for pending users without issuing an OTP or allowing sign-in', async () => {
      const email = 'pending-challenge@example.com'
      const response = await postWaitlistJoin(email)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body).toEqual({ success: true, challengeToken: expect.any(String) })
      expect(mockSendSignInEmail).not.toHaveBeenCalled()
      expect(
        await db
          .select()
          .from(verification)
          .where(eq(verification.identifier, `sign-in-otp-${email}`)),
      ).toHaveLength(0)
      await expect(signInWithChallenge(email, testSignInOtp, body.challengeToken)).rejects.toMatchObject({
        status: 'UNAUTHORIZED',
      })
      expect(await db.select().from(user).where(eq(user.email, email))).toHaveLength(0)
    })

    // These tests use auth.api (not HTTP) to avoid Better Auth's HTTP rate limiter
    // which causes flaky 429s when CI runs the suite 5x in the same process.
    // The before/after hooks still execute via auth.api, so challenge token
    // validation is fully exercised.

    it('should reject sign-in without challenge token', async () => {
      const email = 'no-token@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      const { otp } = await sendOtpWithChallenge(email)

      let threw = false
      try {
        await auth.api.signInEmailOTP({ body: { email, otp } })
      } catch {
        threw = true
      }
      expect(threw).toBe(true)
    })

    it('should reject sign-in with wrong challenge token', async () => {
      const email = 'wrong-token@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      const { otp } = await sendOtpWithChallenge(email)

      let threw = false
      try {
        await auth.api.signInEmailOTP({
          body: { email, otp },
          headers: new Headers({ [challengeTokenHeader]: 'wrong-token-value' }),
        })
      } catch {
        threw = true
      }
      expect(threw).toBe(true)
    })

    it('should accept sign-in with correct challenge token and code', async () => {
      const email = 'correct-token@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      const { otp, challengeToken } = await sendOtpWithChallenge(email)

      const result = await signInWithChallenge(email, otp, challengeToken)
      expect(result.user).toBeDefined()
    })

    it('should reject attacker without challenge token even with correct OTP', async () => {
      const victimEmail = 'victim@example.com'
      await insertExistingUser(victimEmail)
      await insertApprovedWaitlist(victimEmail)

      const { otp, challengeToken: victimToken } = await sendOtpWithChallenge(victimEmail)

      // Attacker tries without token
      let attackerSucceeded = false
      try {
        await auth.api.signInEmailOTP({ body: { email: victimEmail, otp } })
        attackerSucceeded = true
      } catch {
        // Expected: UNAUTHORIZED
      }
      expect(attackerSucceeded).toBe(false)

      // Victim succeeds with their token
      const result = await signInWithChallenge(victimEmail, otp, victimToken)
      expect(result.user).toBeDefined()
    })

    it('should store challenge token in database', async () => {
      await insertApprovedWaitlist('db-token@example.com')

      const response = await postWaitlistJoin('db-token@example.com')
      const { challengeToken } = await response.json()

      const records = await db.select().from(otpChallenge).where(eq(otpChallenge.email, 'db-token@example.com'))
      expect(records).toHaveLength(1)
      expect(records[0].challengeToken).toBe(challengeToken)
    })

    it('should auto-create challenge when sendVerificationOTP is called without prior /waitlist/join', async () => {
      const email = 'native-send@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      // Call Better Auth's native send endpoint (no /waitlist/join first)
      await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } })

      // A challenge should have been created on-demand
      const records = await db.select().from(otpChallenge).where(eq(otpChallenge.email, email))
      expect(records).toHaveLength(1)
      expect(records[0].challengeToken).toBeDefined()
    })

    it('should include challenge token in verify URL when created via native send endpoint', async () => {
      const email = 'native-url@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } })
      const call = mockSendSignInEmail.mock.calls.at(-1) as unknown as [{ verifyUrl: string }]
      expect(call[0].verifyUrl).toContain('challengeToken=')
    })

    it('should allow sign-in with challenge created via native send endpoint', async () => {
      const email = 'native-signin@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } })
      const otpCall = mockSendSignInEmail.mock.calls.at(-1) as unknown as [{ otp: string }]
      const otp = otpCall[0].otp

      // Get the auto-created challenge token from DB
      const records = await db.select().from(otpChallenge).where(eq(otpChallenge.email, email))
      const challengeToken = records[0].challengeToken

      const result = await signInWithChallenge(email, otp, challengeToken)
      expect(result.user).toBeDefined()
    })

    it('should block sign-in for pending user even with a valid challenge token (before-hook defense)', async () => {
      const email = 'pending-with-token@example.com'
      // Insert a pending waitlist entry (no existing user, not approved)
      await db.insert(waitlist).values({ id: crypto.randomUUID(), email, status: 'pending' })

      // Manufacture a valid challenge token directly, bypassing /waitlist/join
      const challengeToken = await createTestChallenge(db, email)

      // sendVerificationOTP cleans up the OTP for pending users (Layer 3 defense).
      // Re-insert a valid verification record so the OTP *would* succeed if the
      // before-hook (Layer 2) weren't blocking it — this isolates the before-hook check.
      const otp = '12345678'
      const identifier = `sign-in-otp-${email}`
      await db.insert(verification).values({
        id: crypto.randomUUID(),
        identifier,
        value: otp,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      let errorMessage = ''
      try {
        await signInWithChallenge(email, otp, challengeToken)
      } catch (err: unknown) {
        errorMessage = err instanceof Error ? err.message : String(err)
      }
      // The before-hook blocks with "Sign-in not available", not "INVALID_OTP"
      expect(errorMessage).toContain('Sign-in not available')
    })

    it('should delete challenge token after successful sign-in', async () => {
      const email = 'cleanup@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)

      const { otp, challengeToken } = await sendOtpWithChallenge(email)
      await signInWithChallenge(email, otp, challengeToken)

      const records = await db.select().from(otpChallenge).where(eq(otpChallenge.email, email))
      expect(records).toHaveLength(0)
    })
  })

  // ---------------------------------------------------------------------------
  // Measure 5: 10-minute OTP expiry
  // ---------------------------------------------------------------------------
  describe('Measure 5: 10-minute OTP expiry', () => {
    it('should set OTP expiry to approximately 10 minutes from now', async () => {
      const email = 'expiry-check@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } })

      // Query all verification records for this email (using LIKE to handle any prefix format)
      const records = await db
        .select()
        .from(verification)
        .where(like(verification.identifier, `%${email}%`))
      expect(records).toHaveLength(1)

      const expiresAt = records[0].expiresAt.getTime()
      const now = Date.now()
      const tenMinutes = 10 * 60 * 1000

      // Should be approximately 10 minutes from now (allow 30s tolerance)
      expect(expiresAt).toBeGreaterThan(now + tenMinutes - 30_000)
      expect(expiresAt).toBeLessThan(now + tenMinutes + 30_000)
    })

    it('should reject valid code after expiry', async () => {
      const email = 'expiry-reject@example.com'
      await insertExistingUser(email)
      await insertApprovedWaitlist(email)
      const { otp, challengeToken } = await sendOtpWithChallenge(email)

      // Manually set the verification record's expiresAt to the past
      await db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(like(verification.identifier, `%${email}%`))

      // Should reject the expired OTP
      let threw = false
      try {
        await signInWithChallenge(email, otp, challengeToken)
      } catch {
        threw = true
      }
      expect(threw).toBe(true)
    })
  })
})
