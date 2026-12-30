/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { insertTestUsers } from '@/test-utils/identity'
import { mock } from 'bun:test'
import * as authUtils from '@/auth/utils'
import * as waitlistUtils from '@/waitlist/utils'

const mockSendSignInEmail = mock(() => Promise.resolve())
const mockSendWaitlistNotReadyEmail = mock(() => Promise.resolve())
const mockSendWaitlistJoinedEmail = mock(() => Promise.resolve())

mock.module('@/auth/utils', () => ({
  ...authUtils,
  sendSignInEmail: mockSendSignInEmail,
}))

mock.module('@/waitlist/utils', () => ({
  ...waitlistUtils,
  sendWaitlistNotReadyEmail: mockSendWaitlistNotReadyEmail,
  sendWaitlistJoinedEmail: mockSendWaitlistJoinedEmail,
  sendWaitlistReminderEmail: mock(() => Promise.resolve()),
}))

import { waitlist } from '@/db/schema'
import { challengeTokenHeader } from '@/auth/otp-constants'
import { createAuth } from '@/auth/auth'
import { createTestDb } from '@/test-utils/db'
import { createTestChallenge } from '@/test-utils/otp-challenge'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

describe('Auth - user.isNew in sign-in response', () => {
  let auth: ReturnType<typeof createAuth>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    mockSendSignInEmail.mockClear()

    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db)
  })

  afterEach(async () => {
    if (cleanup) {
      await cleanup()
    }
  })

  it('should return user.isNew: true when user signs in for the first time', async () => {
    await db.insert(waitlist).values({
      id: crypto.randomUUID(),
      email: 'newuser@example.com',
      status: 'approved',
    })

    await auth.api.sendVerificationOTP({
      body: { email: 'newuser@example.com', type: 'sign-in' },
    })

    expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
    const callArgs = (mockSendSignInEmail.mock.calls as unknown as Array<[{ otp: string }]>).at(0)?.[0]
    expect(callArgs?.otp).toBeDefined()
    const otp = callArgs!.otp

    const challengeToken = await createTestChallenge(db, 'newuser@example.com')
    const result = (await auth.api.signInEmailOTP({
      body: { email: 'newuser@example.com', otp },
      headers: new Headers({ [challengeTokenHeader]: challengeToken }),
    })) as unknown as { session: unknown; user: { isNew?: boolean } }

    expect(result.user?.isNew).toBe(true)
    expect(result.session).toBeDefined()
    expect(result.user).toBeDefined()
  })

  it('should return user.isNew: false when existing user signs in again', async () => {
    const existingUserId = crypto.randomUUID()

    await insertTestUsers(db, {
      id: existingUserId,
      name: 'Existing User',
      email: 'existing-isnewuser@example.com',
      emailVerified: true,
      isNew: false,
    })

    await auth.api.sendVerificationOTP({
      body: { email: 'existing-isnewuser@example.com', type: 'sign-in' },
    })

    expect(mockSendSignInEmail).toHaveBeenCalledTimes(1)
    const callArgs = (mockSendSignInEmail.mock.calls as unknown as Array<[{ otp: string }]>).at(0)?.[0]
    expect(callArgs?.otp).toBeDefined()
    const otp = callArgs!.otp

    const challengeToken = await createTestChallenge(db, 'existing-isnewuser@example.com')
    const result = (await auth.api.signInEmailOTP({
      body: { email: 'existing-isnewuser@example.com', otp },
      headers: new Headers({ [challengeTokenHeader]: challengeToken }),
    })) as unknown as { session: unknown; user: { isNew?: boolean } }

    expect(result.user?.isNew).toBe(false)
    expect(result.session).toBeDefined()
    expect(result.user).toBeDefined()
  })
})

describe('Auth - database transactions', () => {
  // SSO and SCIM need native transactions, and so do the identity plugin's sign-in writes, in
  // every auth mode.
  it('uses a transactional adapter in consumer mode', async () => {
    const { db, cleanup } = await createTestDb()
    try {
      const { adapter } = await createAuth(db).$context
      expect(adapter.options?.adapterConfig.transaction).not.toBe(false)
    } finally {
      await cleanup()
    }
  })
})
