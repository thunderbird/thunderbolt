/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { insertTestUsers } from '@/test-utils/identity'
import { clearSettingsCache } from '@/config/settings'
import { waitlist } from '@/db/schema'
import { challengeTokenHeader } from '@/auth/otp-constants'
import { createAuth } from '@/auth/auth'
import { normalizeEmail } from '@/lib/email'
import { createTestDb } from '@/test-utils/db'
import { createOtpGenerator } from '@/test-utils/otp-generator'
import { createTestChallenge } from '@/test-utils/otp-challenge'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

const mockSendSignInEmail = mock(() => Promise.resolve())
const mockSendWaitlistNotReadyEmail = mock(() => Promise.resolve())
const mockSendWaitlistJoinedEmail = mock(() => Promise.resolve())
const emailDeps = {
  sendSignInEmail: mockSendSignInEmail,
  sendWaitlistNotReadyEmail: mockSendWaitlistNotReadyEmail,
  sendWaitlistJoinedEmail: mockSendWaitlistJoinedEmail,
}

describe('Auth Waitlist Integration', () => {
  let auth: ReturnType<typeof createAuth>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    mockSendSignInEmail.mockClear()
    mockSendWaitlistNotReadyEmail.mockClear()
    mockSendWaitlistJoinedEmail.mockClear()

    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db, emailDeps)
  })

  afterEach(async () => {
    delete process.env.WAITLIST_AUTO_APPROVE_DOMAINS
    clearSettingsCache()
    if (cleanup) {
      await cleanup()
    }
  })

  describe('Waitlist gating on sign-in', () => {
    it('should send OTP to approved waitlist user', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'approved@example.com',
        status: 'approved',
      })

      await auth.api.sendVerificationOTP({
        body: { email: 'approved@example.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
    })

    it('should send not-ready email to pending user (without revealing status)', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'pending@example.com',
        status: 'pending',
      })

      // Should succeed (not throw) to prevent revealing waitlist status
      await auth.api.sendVerificationOTP({
        body: { email: 'pending@example.com', type: 'sign-in' },
      })

      // User receives "not ready" email instead of OTP
      expect(mockSendSignInEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(1)
    })

    it('should put a removed user back to pending and send the joined email', async () => {
      await db.insert(waitlist).values({ id: crypto.randomUUID(), email: 'removed@example.com', status: 'removed' })

      await auth.api.sendVerificationOTP({
        body: { email: 'removed@example.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistJoinedEmail).toHaveBeenCalledTimes(1)
      const [entry] = await db.select().from(waitlist).where(eq(waitlist.email, 'removed@example.com'))
      expect(entry.status).toBe('pending')
    })

    it('should add unknown user to waitlist and send joined email (without revealing status)', async () => {
      // Should succeed (not throw) to prevent revealing whether email exists
      await auth.api.sendVerificationOTP({
        body: { email: 'unknown@example.com', type: 'sign-in' },
      })

      // User added to waitlist and receives joined email (not OTP)
      expect(mockSendSignInEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistJoinedEmail).toHaveBeenCalledTimes(1)

      // Verify user was added to waitlist
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'unknown@example.com'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('pending')
    })

    it('should allow existing user to sign in regardless of waitlist', async () => {
      // Existing users bypass waitlist check
      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email: 'existing@example.com',
        name: 'Existing User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      await auth.api.sendVerificationOTP({
        body: { email: 'existing@example.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
    })

    it('should send OTP when user exists in both users table and waitlist as approved', async () => {
      // This is the exact scenario from the bug report (chris@cjroth.com)
      const email = 'dual-entry@example.com'

      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email,
        name: 'Dual Entry User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email,
        status: 'approved',
      })

      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistJoinedEmail).toHaveBeenCalledTimes(0)
    })

    it('should auto-approve and send OTP for auto-approve domain user (via hook path)', async () => {
      // Set auto-approve domain
      process.env.WAITLIST_AUTO_APPROVE_DOMAINS = 'autoapprove.com'
      clearSettingsCache()

      await auth.api.sendVerificationOTP({
        body: { email: 'newuser@autoapprove.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistJoinedEmail).toHaveBeenCalledTimes(0)

      // Verify the waitlist entry was created as approved
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, 'newuser@autoapprove.com'))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })

    it('should upgrade pending user to approved when domain becomes auto-approved', async () => {
      const email = 'upgrader@newlyapproved.com'

      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email,
        status: 'pending',
      })

      process.env.WAITLIST_AUTO_APPROVE_DOMAINS = 'newlyapproved.com'
      clearSettingsCache()

      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)

      // Verify the waitlist entry was upgraded to approved
      const entries = await db.select().from(waitlist).where(eq(waitlist.email, email))
      expect(entries).toHaveLength(1)
      expect(entries[0].status).toBe('approved')
    })

    it('should deterministically send OTP for approved user on repeated calls', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'deterministic@example.com',
        status: 'approved',
      })

      // Call twice
      await auth.api.sendVerificationOTP({
        body: { email: 'deterministic@example.com', type: 'sign-in' },
      })
      await auth.api.sendVerificationOTP({
        body: { email: 'deterministic@example.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(2)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)
      expect(mockSendWaitlistJoinedEmail).toHaveBeenCalledTimes(0)
    })

    it('should normalize email consistently between waitlist and auth', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: normalizeEmail('USER@EXAMPLE.COM'),
        status: 'approved',
      })

      // Different case should still match due to normalization
      await auth.api.sendVerificationOTP({
        body: { email: 'user@example.com', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
    })
  })

  describe('Email normalization edge cases', () => {
    it('should match waitlist entry regardless of input email case', async () => {
      await db.insert(waitlist).values({
        id: crypto.randomUUID(),
        email: 'mixed-case@example.com',
        status: 'approved',
      })

      // Uppercase input should match lowercase DB entry
      await auth.api.sendVerificationOTP({
        body: { email: 'MIXED-CASE@EXAMPLE.COM', type: 'sign-in' },
      })

      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
      expect(mockSendWaitlistNotReadyEmail).toHaveBeenCalledTimes(0)

      // Mixed case also works
      mockSendSignInEmail.mockClear()
      await auth.api.sendVerificationOTP({
        body: { email: 'Mixed-Case@Example.COM', type: 'sign-in' },
      })
      expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
    })
  })

  describe('OTP resend strategy (reuse)', () => {
    it('should reuse the same OTP on repeated sends instead of generating a new one', async () => {
      const generateSignInOtp = mock(createOtpGenerator())
      auth = createAuth(db, { ...emailDeps, generateSignInOtp })
      const email = 'reuse-test@example.com'
      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email,
        name: 'Reuse Test User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      // First OTP send
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })
      const firstCall = mockSendSignInEmail.mock.calls[0] as unknown as [{ otp: string }]
      const firstOtp = firstCall[0].otp

      // Second OTP send — should reuse the same OTP
      mockSendSignInEmail.mockClear()
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })
      const secondCall = mockSendSignInEmail.mock.calls[0] as unknown as [{ otp: string }]
      const secondOtp = secondCall[0].otp

      expect(secondOtp).toBe(firstOtp)
      expect(generateSignInOtp).toHaveBeenCalledTimes(1)
    })

    it('should not reset attempt counter when OTP is resent', async () => {
      const email = 'counter-test@example.com'
      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email,
        name: 'Counter Test User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      // Send OTP and capture the real code
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })
      const otpCall = mockSendSignInEmail.mock.calls[0] as unknown as [{ otp: string }]
      const correctOtp = otpCall[0].otp

      const challengeToken = await createTestChallenge(db, email)

      // Make 2 wrong attempts (of 3 allowed) — counter goes to 2
      for (let i = 0; i < 2; i++) {
        try {
          await auth.api.signInEmailOTP({
            body: { email, otp: '00000000' },
            headers: new Headers({ [challengeTokenHeader]: challengeToken }),
          })
        } catch {
          // Expected: INVALID_OTP
        }
      }

      // Resend OTP — with "reuse" strategy, counter should NOT reset (stays at 2)
      mockSendSignInEmail.mockClear()
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })

      // Make 1 more wrong attempt — this is the 3rd total, counter goes to 3
      try {
        await auth.api.signInEmailOTP({
          body: { email, otp: '00000000' },
          headers: new Headers({ [challengeTokenHeader]: challengeToken }),
        })
      } catch {
        // Expected: INVALID_OTP
      }

      // Now try with the CORRECT OTP. If the counter was preserved (3 >= 3),
      // this must fail. If it had been reset by the resend, this would succeed
      // because the counter would only be at 1.
      let signInSucceeded = false
      try {
        await auth.api.signInEmailOTP({
          body: { email, otp: correctOtp },
          headers: new Headers({ [challengeTokenHeader]: challengeToken }),
        })
        signInSucceeded = true
      } catch {
        // Expected: locked out because counter was preserved
      }
      expect(signInSucceeded).toBe(false)
    })

    it('should only allow 3 verification attempts before locking out', async () => {
      const email = 'lockout-test@example.com'
      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email,
        name: 'Lockout Test User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      // Send OTP
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })

      const challengeToken = await createTestChallenge(db, email)

      // Use up all 3 attempts with wrong OTPs
      for (let i = 0; i < 3; i++) {
        try {
          await auth.api.signInEmailOTP({
            body: { email, otp: '00000000' },
            headers: new Headers({ [challengeTokenHeader]: challengeToken }),
          })
        } catch {
          // Expected: INVALID_OTP or TOO_MANY_ATTEMPTS on 3rd
        }
      }

      // 4th attempt should be locked out
      try {
        await auth.api.signInEmailOTP({
          body: { email, otp: '99999999' },
          headers: new Headers({ [challengeTokenHeader]: challengeToken }),
        })
        expect(true).toBe(false)
      } catch (err: unknown) {
        const code = (err as { body?: { code?: string } }).body?.code ?? ''
        // After 3 attempts, the OTP is deleted — subsequent attempts get INVALID_OTP
        expect(['TOO_MANY_ATTEMPTS', 'INVALID_OTP']).toContain(code)
      }
    })

    it('should generate a fresh OTP with reset counter after attempts are exhausted (known limitation)', async () => {
      // Documents a known limitation: resendStrategy "reuse" only preserves the counter
      // when attempts haven't been fully exhausted. Once all 3 attempts are burned,
      // Better Auth falls through to generate a fresh OTP with counter=0.
      // This is mitigated by the 15s cooldown on /waitlist/join.
      auth = createAuth(db, { ...emailDeps, generateSignInOtp: createOtpGenerator() })
      const email = 'exhausted-resend@example.com'
      await insertTestUsers(db, {
        id: crypto.randomUUID(),
        email,
        name: 'Exhausted Resend User',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      // Send OTP and capture it
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })
      const firstCall = mockSendSignInEmail.mock.calls[0] as unknown as [{ otp: string }]
      const firstOtp = firstCall[0].otp

      const challengeToken = await createTestChallenge(db, email)

      // Exhaust all 3 attempts
      for (let i = 0; i < 3; i++) {
        try {
          await auth.api.signInEmailOTP({
            body: { email, otp: '00000000' },
            headers: new Headers({ [challengeTokenHeader]: challengeToken }),
          })
        } catch {
          // Expected
        }
      }

      await expect(
        auth.api.signInEmailOTP({
          body: { email, otp: firstOtp },
          headers: new Headers({ [challengeTokenHeader]: challengeToken }),
        }),
      ).rejects.toMatchObject({ body: { code: 'TOO_MANY_ATTEMPTS' } })

      await expect(
        auth.api.signInEmailOTP({
          body: { email, otp: firstOtp },
          headers: new Headers({ [challengeTokenHeader]: challengeToken }),
        }),
      ).rejects.toMatchObject({ body: { code: 'INVALID_OTP' } })

      // Resend after exhaustion — generates a fresh OTP with counter=0
      mockSendSignInEmail.mockClear()
      await auth.api.sendVerificationOTP({
        body: { email, type: 'sign-in' },
      })
      const secondCall = mockSendSignInEmail.mock.calls[0] as unknown as [{ otp: string }]
      const freshOtp = secondCall[0].otp
      expect(freshOtp).not.toBe(firstOtp)

      // The fresh OTP works after rejecting the old code.
      const freshChallengeToken = await createTestChallenge(db, email)
      await expect(
        auth.api.signInEmailOTP({
          body: { email, otp: firstOtp },
          headers: new Headers({ [challengeTokenHeader]: freshChallengeToken }),
        }),
      ).rejects.toMatchObject({ body: { code: 'INVALID_OTP' } })
      const result = await auth.api.signInEmailOTP({
        body: { email, otp: freshOtp },
        headers: new Headers({ [challengeTokenHeader]: freshChallengeToken }),
      })
      expect(result.user.email).toBe(email)
    })
  })
})
