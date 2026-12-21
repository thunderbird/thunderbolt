/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { insertTestUsers } from '@/test-utils/identity'
import { createAuth } from '@/auth/auth'
import { session as sessionTable, user } from '@/db/auth-schema'
import { challengeNoncesTable, encryptionMetadataTable, envelopesTable } from '@/db/encryption-schema'
import {
  auditEvent,
  chatThreadsTable,
  devicesTable,
  identityConnection,
  membershipSource,
  orgMembership,
  settingsTable,
  tasksTable,
} from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { issueChallengeNonce } from '@/dal'
import { linkCliSessionToDevice } from '@/dal/sessions'
import { verification } from '@/db/auth-schema'
import type { SecurityNotifications } from '@/lib/security-notifications'
import { mintStepUpOtp, stepUpIdentifier } from '@/lib/step-up-otp'
import { createTestDb } from '@/test-utils/db'
import { createPostgresTestDb, postgresTestUrl, waitForLockWaiters } from '@/test-utils/postgres'
import { registerCliDevice } from '@/test-utils/cli-device'
import { createTestSettings } from '@/test-utils/settings'
import { exportSigningPublicKey, generateSigningKeypair, signChallenge } from '@/test-utils/e2ee'
import { bindOperation, challengeNonceTtlMs, type ChallengeProof } from '@shared/e2ee-types'
import { sessionRejectedCode } from '@shared/session-rejected'
import { createHmac } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { createAccountRoutes } from './account'

const betterAuthSecret = 'better-auth-secret-12345678901234567890'
const signToken = (token: string): string => {
  const sig = createHmac('sha256', betterAuthSecret).update(token).digest('base64')
  return `${token}.${sig}`
}

/**
 * Unique IDs: p() prefixes every ID with a globalThis counter, so a rerun in the same process (as test:backend:5x
 * does) never reuses an ID from an earlier pass. The counter lives on globalThis because bun's --rerun-each reloads
 * the module, which resets module-scope variables.
 */
const counterKey = Symbol.for('account-test-runId')
;(globalThis as Record<symbol, number>)[counterKey] ??= 0

describe('Account API', () => {
  let app: ReturnType<typeof createAccountRoutes>
  let auth: ReturnType<typeof createAuth>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  /** Prefix IDs with the current runId — see top-of-file comment for why. */
  let p: (id: string) => string
  /** Account signing keypair — its public key is stored in encryption_metadata. */
  let signingKeypair: CryptoKeyPair
  let signingPublicKey: string
  /** Recording fake, so sends are asserted without `mock.module`. */
  let sentEmails: Array<{ kind: string; params: Record<string, unknown> }>

  const recordEmail =
    (kind: string) =>
    async (params: Record<string, unknown>): Promise<void> => {
      sentEmails.push({ kind, params })
    }
  const mockNotifications: SecurityNotifications = {
    sendStepUpCode: recordEmail('step-up-code'),
    sendRecoveryPhraseChanged: recordEmail('recovery-phrase-changed'),
    sendDeviceApproved: recordEmail('device-approved'),
    sendRecoveryPhraseUsed: recordEmail('recovery-phrase-used'),
    sendBridgeConnected: recordEmail('bridge-connected'),
    sendEncryptionSetUp: recordEmail('encryption-set-up'),
  }

  beforeEach(async () => {
    const rid = ++(globalThis as Record<symbol, number>)[counterKey]
    p = (id: string) => `${rid}-${id}`
    sentEmails = []
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db)
    app = new Elysia({ prefix: '/v1' }).use(
      createAccountRoutes(auth, createTestSettings({ betterAuthSecret, cliDeviceRegistrationEnabled: true }), db, {
        notifications: mockNotifications,
      }),
    ) as unknown as ReturnType<typeof createAccountRoutes>
    signingKeypair = await generateSigningKeypair()
    signingPublicKey = await exportSigningPublicKey(signingKeypair)
  })

  afterEach(async () => {
    if (cleanup) {
      await cleanup()
    }
  })

  /** Create a user, session, and trusted caller device. Returns { now, callerDeviceId }. */
  const createUserSessionAndDevice = async (userId: string, token: string, callerDeviceId: string) => {
    const now = new Date()
    const expiresAt = new Date(now.getTime() + 3600 * 1000)

    await insertTestUsers(db, {
      id: userId,
      name: 'Test User',
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })

    await db.insert(sessionTable).values({
      id: `session-${userId}`,
      expiresAt,
      token,
      createdAt: now,
      updatedAt: now,
      userId,
      deviceId: callerDeviceId,
    })

    await db.insert(devicesTable).values({
      id: callerDeviceId,
      userId,
      name: 'Caller Device',
      lastSeen: now,
      createdAt: now,
      trusted: true,
    })

    return now
  }

  /** Create a user and persisted session for CLI-account route tests. */
  const createCliSession = async (
    userId: string,
    token: string,
    options: { deviceId?: string; expiresAt?: Date; isAnonymous?: boolean } = {},
  ) => {
    const now = new Date()
    await insertTestUsers(db, {
      id: userId,
      name: 'CLI User',
      email: `${userId}@example.com`,
      emailVerified: !options.isAnonymous,
      isAnonymous: options.isAnonymous ?? false,
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(sessionTable).values({
      id: `cli-session-${userId}`,
      expiresAt: options.expiresAt ?? new Date(now.getTime() + 3600_000),
      token,
      createdAt: now,
      updatedAt: now,
      userId,
      deviceId: options.deviceId ?? null,
    })
    return now
  }

  const registerCli = (
    token: string,
    deviceId: string,
    options: { name?: string; appVersion?: string | null; bindNonce?: string } = {},
  ) => registerCliDevice(app, signToken(token), deviceId, options)

  /** Send the bodyless CLI logout request. */
  const logoutCli = (token: string) =>
    app.handle(
      new Request('http://localhost/v1/account/devices/cli/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${signToken(token)}` },
      }),
    )

  /** Insert v2 encryption metadata (scheme 2) with the account signing public key. */
  const insertV2Metadata = async (userId: string) => {
    await db.insert(encryptionMetadataTable).values({
      userId,
      canaryIv: 'iv-test',
      canaryCtext: 'ctext-test',
      signingPublicKey,
      kdfSalt: 'salt-test',
      schemeVersion: 2,
      primaryKeyId: '0',
      keyVersion: 1,
      createdAt: new Date(),
    })
  }

  /**
   * Insert a single-use 'revoke' challenge nonce and sign it — the challenge
   * route is not mounted in this suite, so tests seed the nonce directly. Pass a
   * different keypair to forge an invalid signature.
   */
  const makeRevokeProof = async (
    userId: string,
    callerDeviceId: string,
    keypair: CryptoKeyPair = signingKeypair,
  ): Promise<ChallengeProof> => {
    const nonce = crypto.randomUUID()
    await db.insert(challengeNoncesTable).values({
      nonce,
      userId,
      operation: 'revoke',
      deviceId: callerDeviceId,
      expiresAt: new Date(Date.now() + 3600 * 1000),
      consumed: false,
      createdAt: new Date(),
    })
    const signature = await signChallenge(keypair.privateKey, nonce, 'revoke', callerDeviceId)
    return { signature, nonce, operation: 'revoke', deviceId: callerDeviceId }
  }

  /** Build a revoke request with proper headers and body. */
  const revokeRequest = (
    deviceId: string,
    token: string,
    opts?: { callerDeviceId?: string; proof?: ChallengeProof; omitDeviceHeader?: boolean },
  ) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${signToken(token)}`,
      'Content-Type': 'application/json',
    }
    if (!opts?.omitDeviceHeader && opts?.callerDeviceId) {
      headers['X-Device-ID'] = opts.callerDeviceId
    }
    const body = opts?.proof ? JSON.stringify({ proof: opts.proof }) : '{}'
    return new Request(`http://localhost/v1/account/devices/${deviceId}/revoke`, {
      method: 'POST',
      headers,
      body,
    })
  }

  describe('CLI account device lifecycle', () => {
    it('keeps CLI registration unavailable until the server rollout gate is enabled', async () => {
      const userId = p('cli-rollout-disabled-user')
      const token = p('cli-rollout-disabled-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      const disabledApp = new Elysia({ prefix: '/v1' }).use(
        createAccountRoutes(auth, createTestSettings({ betterAuthSecret, cliDeviceRegistrationEnabled: false }), db),
      )

      const response = await registerCliDevice(disabledApp, signToken(token), deviceId)

      expect(response.status).toBe(404)
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
    })

    it('registers an exact CLI row, binds the real session, and idempotently touches the same row', async () => {
      const userId = p('cli-register-user')
      const token = p('cli-register-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)

      const registered = await registerCli(token, deviceId, { name: 'Workstation', appVersion: '1.0.0' })
      expect(registered.status).toBe(200)
      expect(await registered.json()).toEqual({ deviceId, state: 'registered' })

      const [firstRow] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(firstRow).toMatchObject({
        id: deviceId,
        userId,
        name: 'Workstation',
        appVersion: '1.0.0',
        deviceType: 'cli',
        trusted: true,
        approvalPending: false,
        publicKey: null,
        mlkemPublicKey: null,
        nodeId: null,
        nodeIdAttestedAt: null,
        revokedAt: null,
      })
      const [boundSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(boundSession.deviceId).toBe(deviceId)

      await db.insert(devicesTable).values(
        Array.from({ length: 9 }, (_, index) => ({
          id: p(`cli-touch-cap-device-${index}`),
          userId,
          name: `Device ${index}`,
          trusted: true,
          lastSeen: firstRow.lastSeen!,
          createdAt: firstRow.createdAt!,
        })),
      )

      const touched = await registerCli(token, deviceId, { name: 'Renamed Workstation', appVersion: '1.1.0' })
      expect(touched.status).toBe(200)
      expect(await touched.json()).toEqual({ deviceId, state: 'registered' })
      const rows = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        name: 'Renamed Workstation',
        appVersion: '1.1.0',
        createdAt: firstRow.createdAt,
        deviceType: 'cli',
        trusted: true,
        approvalPending: false,
      })
      expect(rows[0].lastSeen!.getTime()).toBeGreaterThanOrEqual(firstRow.lastSeen!.getTime())
    })

    // Better Auth's defaults, which createAuth keeps: a session lasts 7 days and is extended at most once a day.
    const sessionLifetimeMs = 7 * 24 * 3600_000

    it('extends a session last refreshed more than a day ago, as inference does', async () => {
      const userId = p('cli-refresh-user')
      const token = p('cli-refresh-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token, { expiresAt: new Date(Date.now() + sessionLifetimeMs - 2 * 24 * 3600_000) })
      const before = Date.now()

      expect((await registerCli(token, deviceId)).status).toBe(200)

      const [refreshed] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(refreshed.expiresAt.getTime()).toBeGreaterThanOrEqual(before + sessionLifetimeMs)
      expect(refreshed.deviceId).toBe(deviceId)
    })

    it('keeps the expiry of a session refreshed within the last day', async () => {
      const userId = p('cli-fresh-user')
      const token = p('cli-fresh-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const expiresAt = new Date(Date.now() + sessionLifetimeMs - 3600_000)
      await createCliSession(userId, token, { expiresAt })

      expect((await registerCli(token, deviceId)).status).toBe(200)

      const [persisted] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persisted.expiresAt).toEqual(expiresAt)
    })

    it('rejects malformed and non-canonical CLI device IDs without creating a row', async () => {
      const userId = p('cli-invalid-id-user')
      const token = p('cli-invalid-id-token')
      await createCliSession(userId, token)
      const invalidIds = ['cli-not-a-uuid', 'cli-019F0000-0000-7000-8000-000000000001', crypto.randomUUID()]

      for (const deviceId of invalidIds) {
        const response = await registerCli(token, deviceId)
        expect(response.status).toBe(400)
        expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      }
    })

    it('rejects a missing X-App-Version without creating or binding a CLI device', async () => {
      const userId = p('cli-missing-version-user')
      const token = p('cli-missing-version-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)

      const response = await registerCli(token, deviceId, { appVersion: null })

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ code: 'INVALID_APP_VERSION' })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
    })

    it('rejects a blank X-App-Version without creating or binding a CLI device', async () => {
      const userId = p('cli-blank-version-user')
      const token = p('cli-blank-version-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)

      const response = await registerCli(token, deviceId, { appVersion: '   ' })

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ code: 'INVALID_APP_VERSION' })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
    })

    it('requires the persisted session binding to be null or the same CLI device', async () => {
      const userId = p('cli-bound-user')
      const token = p('cli-bound-token')
      const existingDeviceId = `cli-${crypto.randomUUID()}`
      const attemptedDeviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token, { deviceId: existingDeviceId })
      const now = new Date()
      await db.insert(devicesTable).values({
        id: existingDeviceId,
        userId,
        name: 'Existing CLI',
        deviceType: 'cli',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      const response = await registerCli(token, attemptedDeviceId)

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ code: 'SESSION_DEVICE_MISMATCH' })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, attemptedDeviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBe(existingDeviceId)
    })

    describe('re-registering an enrolled CLI', () => {
      type Enrolment = 'pending' | 'approved'

      const seedEnrolledCli = async (userId: string, token: string, enrolment: Enrolment) => {
        const deviceId = `cli-${crypto.randomUUID()}`
        await createCliSession(userId, token, { deviceId })
        const now = new Date()
        await db.insert(devicesTable).values({
          id: deviceId,
          userId,
          name: 'Enrolled CLI',
          deviceType: 'cli',
          trusted: enrolment === 'approved',
          approvalPending: enrolment === 'pending',
          publicKey: 'cli-public-key',
          mlkemPublicKey: 'cli-mlkem-public-key',
          lastSeen: now,
          createdAt: now,
        })
        if (enrolment === 'approved') {
          await db.insert(envelopesTable).values({
            deviceId,
            userId,
            wrappedCk: 'wrapped-for-cli',
            createdAt: now,
            updatedAt: now,
          })
        }
        return deviceId
      }

      const readCli = async (deviceId: string) => {
        const [row] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
        return row
      }

      it.each(['pending', 'approved'] as const)(
        'keeps a %s CLI enrolled when its already-bound session registers again',
        async (enrolment) => {
          const userId = p(`cli-keep-${enrolment}`)
          const token = p(`cli-keep-${enrolment}-token`)
          const deviceId = await seedEnrolledCli(userId, token, enrolment)

          const response = await registerCli(token, deviceId, { name: 'Renamed CLI' })

          expect(response.status).toBe(200)
          const row = await readCli(deviceId)
          expect(row).toMatchObject({
            name: 'Renamed CLI',
            trusted: enrolment === 'approved',
            approvalPending: enrolment === 'pending',
            publicKey: 'cli-public-key',
            mlkemPublicKey: 'cli-mlkem-public-key',
          })
          const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))
          expect(envelopes).toHaveLength(enrolment === 'approved' ? 1 : 0)
        },
      )

      const seedSecondSession = async (userId: string, label: string) => {
        const secondToken = p(`cli-rebind-${label}-second`)
        const now = new Date()
        await db.insert(sessionTable).values({
          id: `second-session-${userId}`,
          expiresAt: new Date(now.getTime() + 3600_000),
          token: secondToken,
          createdAt: now,
          updatedAt: now,
          userId,
          deviceId: null,
        })
        return secondToken
      }

      const mintBindNonce = async (userId: string, deviceId: string) =>
        (await issueChallengeNonce(db, { userId, operation: bindOperation, deviceId, ttlMs: challengeNonceTtlMs }))
          .nonce

      const expectUnchanged = async (deviceId: string, secondToken: string, enrolment: Enrolment) => {
        expect(await readCli(deviceId)).toMatchObject({
          trusted: enrolment === 'approved',
          approvalPending: enrolment === 'pending',
          publicKey: 'cli-public-key',
          mlkemPublicKey: 'cli-mlkem-public-key',
        })
        const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))
        expect(envelopes).toHaveLength(enrolment === 'approved' ? 1 : 0)
        const [second] = await db.select().from(sessionTable).where(eq(sessionTable.token, secondToken))
        expect(second.deviceId).toBeNull()
      }

      it.each(['pending', 'approved'] as const)(
        'refuses a second session binding to a %s CLI without key proof',
        async (enrolment) => {
          const userId = p(`cli-rebind-${enrolment}`)
          const deviceId = await seedEnrolledCli(userId, p(`cli-rebind-${enrolment}-token`), enrolment)
          const secondToken = await seedSecondSession(userId, enrolment)

          const response = await registerCli(secondToken, deviceId)

          expect(response.status).toBe(409)
          expect(await response.json()).toEqual({ code: 'DEVICE_KEY_PROOF_REQUIRED' })
          await expectUnchanged(deviceId, secondToken, enrolment)
        },
      )

      it.each(['pending', 'approved'] as const)(
        'binds a second session to a %s CLI with a valid bind nonce',
        async (enrolment) => {
          const userId = p(`cli-proof-${enrolment}`)
          const deviceId = await seedEnrolledCli(userId, p(`cli-proof-${enrolment}-token`), enrolment)
          const secondToken = await seedSecondSession(userId, `proof-${enrolment}`)
          const nonce = await mintBindNonce(userId, deviceId)

          const response = await registerCli(secondToken, deviceId, { bindNonce: nonce })

          expect(response.status).toBe(200)
          expect(await readCli(deviceId)).toMatchObject({
            trusted: enrolment === 'approved',
            approvalPending: enrolment === 'pending',
            publicKey: 'cli-public-key',
          })
          const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))
          expect(envelopes).toHaveLength(enrolment === 'approved' ? 1 : 0)
          const [second] = await db.select().from(sessionTable).where(eq(sessionTable.token, secondToken))
          expect(second.deviceId).toBe(deviceId)
        },
      )

      it('refuses a bind nonce issued for another device and a replayed one', async () => {
        const userId = p('cli-proof-bad')
        const deviceId = await seedEnrolledCli(userId, p('cli-proof-bad-token'), 'approved')
        const secondToken = await seedSecondSession(userId, 'proof-bad')

        const foreign = await mintBindNonce(userId, `cli-${crypto.randomUUID()}`)
        expect((await registerCli(secondToken, deviceId, { bindNonce: foreign })).status).toBe(409)

        const nonce = await mintBindNonce(userId, deviceId)
        expect((await registerCli(secondToken, deviceId, { bindNonce: nonce })).status).toBe(200)
        const [bound] = await db.select().from(sessionTable).where(eq(sessionTable.token, secondToken))
        await db.update(sessionTable).set({ deviceId: null }).where(eq(sessionTable.id, bound.id))

        const replay = await registerCli(secondToken, deviceId, { bindNonce: nonce })
        expect(replay.status).toBe(409)
        expect(await replay.json()).toEqual({ code: 'DEVICE_KEY_PROOF_REQUIRED' })
        await expectUnchanged(deviceId, secondToken, 'approved')
      })
    })

    it('serializes competing registrations so only one device wins the session bind', async () => {
      const userId = p('cli-bind-race-user')
      const token = p('cli-bind-race-token')
      const deviceIds = [`cli-${crypto.randomUUID()}`, `cli-${crypto.randomUUID()}`]
      await createCliSession(userId, token)

      const responses = await Promise.all(deviceIds.map((deviceId) => registerCli(token, deviceId)))
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 409])

      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(deviceIds).toContain(persistedSession.deviceId!)
      const winnerRows = await db.select().from(devicesTable).where(eq(devicesTable.id, persistedSession.deviceId!))
      const losingDeviceId = deviceIds.find((deviceId) => deviceId !== persistedSession.deviceId)!
      const loserRows = await db.select().from(devicesTable).where(eq(devicesTable.id, losingDeviceId))
      expect(winnerRows).toHaveLength(1)
      expect(loserRows).toHaveLength(0)
    })

    it('returns authoritative 401 and rolls back the CLI row when the session is deleted before bind', async () => {
      const userId = p('cli-bind-delete-user')
      const token = p('cli-bind-delete-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      const deleteBeforeBind: typeof linkCliSessionToDevice = async (
        database,
        sessionId,
        targetDeviceId,
        targetUserId,
      ) => {
        await database.delete(sessionTable).where(eq(sessionTable.id, sessionId))
        return linkCliSessionToDevice(database, sessionId, targetDeviceId, targetUserId)
      }
      const boundaryApp = new Elysia({ prefix: '/v1' }).use(
        createAccountRoutes(auth, createTestSettings({ betterAuthSecret, cliDeviceRegistrationEnabled: true }), db, {
          linkCliSessionToDevice: deleteBeforeBind,
        }),
      )

      const response = await registerCliDevice(boundaryApp, signToken(token), deviceId)

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
    })

    it('returns authoritative 401 and rolls back the CLI row when the session expires before bind', async () => {
      const userId = p('cli-bind-expiry-user')
      const token = p('cli-bind-expiry-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      const expireBeforeBind: typeof linkCliSessionToDevice = async (
        database,
        sessionId,
        targetDeviceId,
        targetUserId,
      ) => {
        await database
          .update(sessionTable)
          .set({ expiresAt: new Date(Date.now() - 1_000) })
          .where(eq(sessionTable.id, sessionId))
        return linkCliSessionToDevice(database, sessionId, targetDeviceId, targetUserId)
      }
      const boundaryApp = new Elysia({ prefix: '/v1' }).use(
        createAccountRoutes(auth, createTestSettings({ betterAuthSecret, cliDeviceRegistrationEnabled: true }), db, {
          linkCliSessionToDevice: expireBeforeBind,
        }),
      )

      const response = await registerCliDevice(boundaryApp, signToken(token), deviceId)

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
    })

    it('returns 409 and rolls back the CLI row when bind discovers an active session bound elsewhere', async () => {
      const userId = p('cli-bind-conflict-user')
      const token = p('cli-bind-conflict-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const competingDeviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      const bindCompetingDevice: typeof linkCliSessionToDevice = async (database, sessionId) => {
        await database.update(sessionTable).set({ deviceId: competingDeviceId }).where(eq(sessionTable.id, sessionId))
        return { status: 'conflict' }
      }
      const boundaryApp = new Elysia({ prefix: '/v1' }).use(
        createAccountRoutes(auth, createTestSettings({ betterAuthSecret, cliDeviceRegistrationEnabled: true }), db, {
          linkCliSessionToDevice: bindCompetingDevice,
        }),
      )

      const response = await registerCliDevice(boundaryApp, signToken(token), deviceId)

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ code: 'SESSION_DEVICE_MISMATCH' })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
    })

    it('registers a CLI row when bridge rows alone would fill the cap', async () => {
      const userId = p('cli-cap-br-user')
      const token = p('cli-cap-br-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(userId, token)
      await db.insert(devicesTable).values([
        { id: p('cli-cap-br-laptop'), userId, name: 'Laptop', trusted: true, lastSeen: now, createdAt: now },
        ...Array.from({ length: 9 }, (_, index) => ({
          id: p(`cli-cap-br-${index}`),
          userId,
          name: `Bridge ${index}`,
          trusted: true,
          deviceType: 'bridge' as const,
          lastSeen: now,
          createdAt: now,
        })),
      ])

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(200)
    })

    it('enforces the active-device cap for a new CLI row', async () => {
      const userId = p('cli-cap-user')
      const token = p('cli-cap-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(userId, token)
      await db.insert(devicesTable).values(
        Array.from({ length: 10 }, (_, index) => ({
          id: p(`cli-cap-device-${index}`),
          userId,
          name: `Device ${index}`,
          trusted: true,
          lastSeen: now,
          createdAt: now,
        })),
      )

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({ code: 'DEVICE_LIMIT_REACHED' })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
    })

    it('does not convert a colliding row owned by another account', async () => {
      const ownerId = p('cli-collision-owner')
      const callerId = p('cli-collision-caller')
      const callerToken = p('cli-collision-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(ownerId, p('cli-collision-owner-token'))
      await createCliSession(callerId, callerToken)
      await db.insert(devicesTable).values({
        id: deviceId,
        userId: ownerId,
        name: 'Owner Device',
        deviceType: 'cli',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      const response = await registerCli(callerToken, deviceId)

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ code: 'DEVICE_ID_TAKEN' })
      const [persisted] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(persisted).toMatchObject({ userId: ownerId, name: 'Owner Device', deviceType: 'cli' })
      const [callerSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, callerToken))
      expect(callerSession.deviceId).toBeNull()
    })

    it('returns DEVICE_DISCONNECTED without resurrecting a CLI tombstone', async () => {
      const userId = p('cli-tombstone-user')
      const token = p('cli-tombstone-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(userId, token)
      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Revoked CLI',
        deviceType: 'cli',
        trusted: false,
        revokedAt: now,
        lastSeen: now,
        createdAt: now,
      })

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ code: 'DEVICE_DISCONNECTED' })
      const [persisted] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(persisted).toMatchObject({ name: 'Revoked CLI', trusted: false, revokedAt: now })
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
      // The session ends in an hour, so it is due for a refresh, but a refused registration doesn't count as use.
      expect(persistedSession.expiresAt.getTime()).toBe(now.getTime() + 3600_000)
    })

    it('rejects an expired but correctly signed bearer on registration without mutation', async () => {
      const userId = p('cli-expired-register-user')
      const token = p('cli-expired-register-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const expiresAt = new Date(Date.now() - 1_000)
      await createCliSession(userId, token, { expiresAt })

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
      expect(persistedSession.expiresAt).toEqual(expiresAt)
    })

    it('rejects an expired but correctly signed bearer on logout without mutation', async () => {
      const userId = p('cli-expired-logout-user')
      const token = p('cli-expired-logout-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(userId, token, {
        deviceId,
        expiresAt: new Date(Date.now() - 1_000),
      })
      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Expired Session CLI',
        deviceType: 'cli',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      const response = await logoutCli(token)

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      const [persistedDevice] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(persistedDevice.revokedAt).toBeNull()
      expect(await db.select().from(sessionTable).where(eq(sessionTable.token, token))).toHaveLength(1)
    })

    it('rejects PAT authentication without creating or binding a CLI device', async () => {
      const userId = p('cli-pat-user')
      const token = p('cli-pat-session-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      const apiKey = await auth.api.createApiKey({
        body: {},
        headers: new Headers({ Authorization: `Bearer ${signToken(token)}` }),
      })

      const response = await app.handle(
        new Request('http://localhost/v1/account/devices/cli', {
          method: 'PUT',
          headers: {
            'x-api-key': apiKey.key,
            'X-Device-ID': deviceId,
            'X-Device-Name': 'PAT CLI',
          },
        }),
      )

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()

      const logoutResponse = await app.handle(
        new Request('http://localhost/v1/account/devices/cli/logout', {
          method: 'POST',
          headers: { 'x-api-key': apiKey.key },
        }),
      )
      expect(logoutResponse.status).toBe(401)
      expect(await db.select().from(sessionTable).where(eq(sessionTable.token, token))).toHaveLength(1)
    })

    it('rejects a synthetic authenticated session that has no persisted session row', async () => {
      const userId = p('cli-synthetic-user')
      const now = new Date()
      await insertTestUsers(db, {
        id: userId,
        name: 'Synthetic User',
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      const deviceId = `cli-${crypto.randomUUID()}`

      const response = await app.handle(
        new Request('http://localhost/v1/account/devices/cli', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${signToken(p('synthetic-token'))}`,
            'X-Device-ID': deviceId,
            'X-Device-Name': 'Synthetic CLI',
          },
        }),
      )

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
    })

    it('rejects an anonymous persisted account session', async () => {
      const userId = p('cli-anonymous-user')
      const token = p('cli-anonymous-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token, { isAnonymous: true })

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized', code: sessionRejectedCode })
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
    })

    it('refuses registration for a blocked member without creating or binding a device, and still lets them log out', async () => {
      const userId = p('cli-blocked-user')
      const token = p('cli-blocked-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      await createCliSession(userId, token)
      await db.update(orgMembership).set({ blockedAt: new Date() }).where(eq(orgMembership.userId, userId))

      const response = await registerCli(token, deviceId)

      expect(response.status).toBe(401)
      expect(await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))).toHaveLength(0)
      const [persistedSession] = await db.select().from(sessionTable).where(eq(sessionTable.token, token))
      expect(persistedSession.deviceId).toBeNull()
      expect((await logoutCli(token)).status).not.toBe(401)
    })

    it('self-logout soft-revokes the bound CLI device and deletes every linked session', async () => {
      const userId = p('cli-self-logout-user')
      const token = p('cli-self-logout-token')
      const deviceId = `cli-${crypto.randomUUID()}`
      const now = await createCliSession(userId, token, { deviceId })
      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Logout CLI',
        deviceType: 'cli',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })
      await db.insert(sessionTable).values({
        id: p('cli-self-logout-second-session'),
        expiresAt: new Date(now.getTime() + 3600_000),
        token: p('cli-self-logout-second-token'),
        createdAt: now,
        updatedAt: now,
        userId,
        deviceId,
      })

      const response = await logoutCli(token)

      expect(response.status).toBe(204)
      expect(await response.text()).toBe('')
      const [persistedDevice] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(persistedDevice.revokedAt).not.toBeNull()
      expect(persistedDevice.trusted).toBe(false)
      expect(await db.select().from(sessionTable).where(eq(sessionTable.deviceId, deviceId))).toHaveLength(0)
      expect(await db.select().from(auditEvent).where(eq(auditEvent.targetId, deviceId))).toMatchObject([
        { action: 'auth.sign_out', outcome: 'success', actorId: userId, targetType: 'device' },
      ])
    })

    it('does not log out or revoke a session bound to a non-CLI device', async () => {
      const userId = p('cli-logout-normal-user')
      const token = p('cli-logout-normal-token')
      const deviceId = p('cli-logout-normal-device')
      const now = await createCliSession(userId, token, { deviceId })
      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Normal Device',
        deviceType: 'normal',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      const response = await logoutCli(token)

      expect(response.status).toBe(409)
      const [persistedDevice] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(persistedDevice.revokedAt).toBeNull()
      expect(await db.select().from(sessionTable).where(eq(sessionTable.token, token))).toHaveLength(1)
    })

    it('remote revoke uses the same soft-revoke and linked-session deletion path for a CLI target', async () => {
      const userId = p('cli-remote-revoke-user')
      const token = p('cli-remote-revoke-token')
      const callerDeviceId = p('cli-remote-revoke-caller')
      const targetDeviceId = `cli-${crypto.randomUUID()}`
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await db.insert(devicesTable).values({
        id: targetDeviceId,
        userId,
        name: 'Remote CLI',
        deviceType: 'cli',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })
      await db.insert(sessionTable).values({
        id: p('cli-remote-linked-session'),
        expiresAt: new Date(now.getTime() + 3600_000),
        token: p('cli-remote-linked-token'),
        createdAt: now,
        updatedAt: now,
        userId,
        deviceId: targetDeviceId,
      })

      const response = await app.handle(revokeRequest(targetDeviceId, token, { callerDeviceId }))

      expect(response.status).toBe(204)
      const [persistedDevice] = await db.select().from(devicesTable).where(eq(devicesTable.id, targetDeviceId))
      expect(persistedDevice.revokedAt).not.toBeNull()
      expect(await db.select().from(sessionTable).where(eq(sessionTable.deviceId, targetDeviceId))).toHaveLength(0)
      expect(await db.select().from(auditEvent).where(eq(auditEvent.targetId, targetDeviceId))).toMatchObject([
        { action: 'auth.session_revoked', outcome: 'success', actorId: userId, targetType: 'device' },
      ])
    })

    it('rejects a trusted CLI caller for E2EE remote revoke', async () => {
      const userId = p('cli-e2ee-revoke-user')
      const token = p('cli-e2ee-revoke-token')
      // A schema-valid id (≤36 chars) so the signed proof clears body validation
      // and the request reaches the trust check — deviceType 'cli', not the id
      // prefix, is what the route rejects on.
      const callerDeviceId = p('cli-e2ee-caller')
      const targetDeviceId = p('cli-e2ee-revoke-target')
      const now = await createCliSession(userId, token, { deviceId: callerDeviceId })
      await db.insert(devicesTable).values([
        {
          id: callerDeviceId,
          userId,
          name: 'CLI Caller',
          deviceType: 'cli',
          trusted: true,
          lastSeen: now,
          createdAt: now,
        },
        {
          id: targetDeviceId,
          userId,
          name: 'Normal Target',
          deviceType: 'normal',
          trusted: true,
          lastSeen: now,
          createdAt: now,
        },
      ])
      await insertV2Metadata(userId)

      const response = await app.handle(
        revokeRequest(targetDeviceId, token, { callerDeviceId, proof: await makeRevokeProof(userId, callerDeviceId) }),
      )

      expect(response.status).toBe(403)
      const [persistedTarget] = await db.select().from(devicesTable).where(eq(devicesTable.id, targetDeviceId))
      expect(persistedTarget.revokedAt).toBeNull()
    })

    it('rejects a trusted bridge caller for E2EE remote revoke', async () => {
      const userId = p('bridge-e2ee-revoke-user')
      const token = p('bridge-e2ee-revoke-token')
      const callerDeviceId = p('bridge-e2ee-revoke-caller')
      const targetDeviceId = p('bridge-e2ee-revoke-target')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await db.update(devicesTable).set({ deviceType: 'bridge' }).where(eq(devicesTable.id, callerDeviceId))
      await db.insert(devicesTable).values({
        id: targetDeviceId,
        userId,
        name: 'Normal Target',
        deviceType: 'normal',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })
      await insertV2Metadata(userId)

      const response = await app.handle(
        revokeRequest(targetDeviceId, token, { callerDeviceId, proof: await makeRevokeProof(userId, callerDeviceId) }),
      )

      expect(response.status).toBe(403)
      const [persistedTarget] = await db.select().from(devicesTable).where(eq(devicesTable.id, targetDeviceId))
      expect(persistedTarget.revokedAt).toBeNull()
    })
  })

  describe('POST /v1/account/devices/:id/revoke (session behavior)', () => {
    it('revokes only sessions linked to the revoked device', async () => {
      const userId = p('session-revoke-user')
      const token = p('session-revoke-token')
      const attackerToken = p('session-revoke-attacker-token')
      const deviceId = p('device-to-revoke')
      const myDeviceId = p('my-device')
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 3600 * 1000)

      await insertTestUsers(db, {
        id: userId,
        name: 'Session Revoke User',
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })

      // Create two sessions: one linked to my device, one linked to the compromised device
      const sessionId = p('session-user-revoking')
      const attackerSessionId = p('session-attacker')
      await db.insert(sessionTable).values([
        {
          id: sessionId,
          expiresAt,
          token,
          createdAt: now,
          updatedAt: now,
          userId,
          deviceId: myDeviceId,
        },
        {
          id: attackerSessionId,
          expiresAt,
          token: attackerToken,
          createdAt: now,
          updatedAt: now,
          userId,
          deviceId,
        },
      ])

      await db.insert(devicesTable).values([
        {
          id: myDeviceId,
          userId,
          name: 'My Device',
          trusted: true,
          lastSeen: now,
          createdAt: now,
        },
        {
          id: deviceId,
          userId,
          name: 'Compromised Device',
          lastSeen: now,
          createdAt: now,
        },
      ])

      // No encryption metadata — pre-encryption user path (no canary needed)
      const response = await app.handle(revokeRequest(deviceId, token, { callerDeviceId: myDeviceId }))
      expect(response.status).toBe(204)

      // My session (linked to my device) should still exist
      const revokingSession = await db.select().from(sessionTable).where(eq(sessionTable.id, sessionId))
      expect(revokingSession).toHaveLength(1)

      // The compromised device's session should be deleted
      const attackerSession = await db.select().from(sessionTable).where(eq(sessionTable.id, attackerSessionId))
      expect(attackerSession).toHaveLength(0)
    })

    it('preserves revoking session when it is on a different device', async () => {
      const userId = p('single-session-user')
      const token = p('single-session-token')
      const sessionId = p('session-only-one')
      const myDeviceId = p('my-device-single')
      const deviceId = p('device-single-session')
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 3600 * 1000)

      await insertTestUsers(db, {
        id: userId,
        name: 'Single Session User',
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })

      await db.insert(sessionTable).values({
        id: sessionId,
        expiresAt,
        token,
        createdAt: now,
        updatedAt: now,
        userId,
        deviceId: myDeviceId,
      })

      await db.insert(devicesTable).values([
        {
          id: myDeviceId,
          userId,
          name: 'My Device',
          trusted: true,
          lastSeen: now,
          createdAt: now,
        },
        {
          id: deviceId,
          userId,
          name: 'Device',
          lastSeen: now,
          createdAt: now,
        },
      ])

      const response = await app.handle(revokeRequest(deviceId, token, { callerDeviceId: myDeviceId }))
      expect(response.status).toBe(204)

      // Session should still exist (linked to a different device)
      const sessions = await db.select().from(sessionTable).where(eq(sessionTable.id, sessionId))
      expect(sessions).toHaveLength(1)
    })

    it('does not invalidate sessions when revoking a nonexistent device', async () => {
      const userId = p('nonexistent-revoke-user')
      const token = p('nonexistent-revoke-token')
      const otherToken = p('nonexistent-revoke-other-token')
      const sessionId = p('session-revoker')
      const otherSessionId = p('session-other')
      const callerDeviceId = p('caller-device-nonexist')
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 3600 * 1000)

      await insertTestUsers(db, {
        id: userId,
        name: 'Nonexistent Revoke User',
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })

      await db.insert(devicesTable).values({
        id: callerDeviceId,
        userId,
        name: 'Caller Device',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      await db.insert(sessionTable).values([
        {
          id: sessionId,
          expiresAt,
          token,
          createdAt: now,
          updatedAt: now,
          userId,
          deviceId: callerDeviceId,
        },
        {
          id: otherSessionId,
          expiresAt,
          token: otherToken,
          createdAt: now,
          updatedAt: now,
          userId,
        },
      ])

      // Revoke a device that doesn't exist — pre-encryption user (no canary needed)
      const response = await app.handle(revokeRequest('nonexistent-device', token, { callerDeviceId }))
      expect(response.status).toBe(204)

      // Both sessions should still exist — no device was actually revoked
      const revokerSession = await db.select().from(sessionTable).where(eq(sessionTable.id, sessionId))
      expect(revokerSession).toHaveLength(1)
      const otherSession = await db.select().from(sessionTable).where(eq(sessionTable.id, otherSessionId))
      expect(otherSession).toHaveLength(1)
    })
  })

  describe('DELETE /v1/account', () => {
    it('should return 401 when not authenticated', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/account', {
          method: 'DELETE',
        }),
      )
      expect(response.status).toBe(401)
    })

    it('should return 401 when Authorization header is missing', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/account', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      expect(response.status).toBe(401)
    })

    it('should return 204 and hard-delete user and app data when session is valid', async () => {
      const userId = 'test-user-full-delete'
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 3600 * 1000)

      await insertTestUsers(db, {
        id: userId,
        name: 'Test User',
        email: 'full-delete@example.com',
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })

      const sessionTable = (await import('@/db/auth-schema')).session
      await db.insert(sessionTable).values({
        id: 'session-full-delete',
        expiresAt,
        token: 'bearer-token-full-delete',
        createdAt: now,
        updatedAt: now,
        userId,
      })

      await db.insert(settingsTable).values({
        key: 'test_setting',
        value: 'value',
        userId,
      })

      const code = await mintStepUpOtp(db, 'account-deletion', 'full-delete@example.com')
      const response = await app.handle(
        new Request('http://localhost/v1/account', {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${signToken('bearer-token-full-delete')}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ stepUpOtp: code }),
        }),
      )

      expect(response.status).toBe(204)

      const usersLeft = await db.select().from(user).where(eq(user.id, userId))
      expect(usersLeft).toHaveLength(0)

      const settingsLeft = await db.select().from(settingsTable).where(eq(settingsTable.userId, userId))
      expect(settingsLeft).toHaveLength(0)
      // The event outlives the user it names.
      expect(
        await db
          .select()
          .from(auditEvent)
          .where(and(eq(auditEvent.action, 'account.deleted'), eq(auditEvent.targetId, userId))),
      ).toMatchObject([{ outcome: 'success', actorId: userId }])
    })

    it('cascade deletes all PowerSync rows when user is deleted (user_id foreign keys)', async () => {
      const userId = 'test-user-cascade-delete'
      const now = new Date()
      const expiresAt = new Date(now.getTime() + 3600 * 1000)

      await insertTestUsers(db, {
        id: userId,
        name: 'Cascade User',
        email: 'cascade-delete@example.com',
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })

      const sessionTable = (await import('@/db/auth-schema')).session
      await db.insert(sessionTable).values({
        id: 'session-cascade-delete',
        expiresAt,
        token: 'bearer-token-cascade-delete',
        createdAt: now,
        updatedAt: now,
        userId,
      })

      await db.insert(settingsTable).values({
        key: 'cascade_setting',
        value: 'v',
        userId,
      })
      await db.insert(devicesTable).values({
        id: 'device-cascade-1',
        userId,
        name: 'Device',
        lastSeen: now,
        createdAt: now,
      })
      await db.insert(tasksTable).values({
        id: 'task-cascade-1',
        item: 'Task',
        userId,
      })
      await db.insert(chatThreadsTable).values({
        id: 'thread-cascade-1',
        title: 'Thread',
        userId,
      })

      const code = await mintStepUpOtp(db, 'account-deletion', 'cascade-delete@example.com')
      const response = await app.handle(
        new Request('http://localhost/v1/account', {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${signToken('bearer-token-cascade-delete')}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ stepUpOtp: code }),
        }),
      )

      expect(response.status).toBe(204)

      const usersLeft = await db.select().from(user).where(eq(user.id, userId))
      expect(usersLeft).toHaveLength(0)

      const settingsLeft = await db.select().from(settingsTable).where(eq(settingsTable.userId, userId))
      expect(settingsLeft).toHaveLength(0)

      const devicesLeft = await db.select().from(devicesTable).where(eq(devicesTable.userId, userId))
      expect(devicesLeft).toHaveLength(0)

      const tasksLeft = await db.select().from(tasksTable).where(eq(tasksTable.userId, userId))
      expect(tasksLeft).toHaveLength(0)

      const threadsLeft = await db.select().from(chatThreadsTable).where(eq(chatThreadsTable.userId, userId))
      expect(threadsLeft).toHaveLength(0)
    })
  })

  describe('account deletion step-up', () => {
    /** A plain full user with a bearer session, and no device or encryption rows. */
    const createPlainUser = async (label: string, opts: { isAnonymous?: boolean; deviceId?: string } = {}) => {
      const userId = p(`u-${label}`)
      const email = `${userId}@example.com`
      const token = p(`tok-${label}`)
      const now = new Date()
      await insertTestUsers(db, {
        id: userId,
        name: 'Delete Me',
        email,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
        ...(opts.isAnonymous === undefined ? {} : { isAnonymous: opts.isAnonymous }),
      })
      await db.insert(sessionTable).values({
        id: p(`sess-${label}`),
        expiresAt: new Date(now.getTime() + 3600 * 1000),
        token,
        createdAt: now,
        updatedAt: now,
        userId,
        ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
      })
      return { userId, email, auth: `Bearer ${signToken(token)}` }
    }

    const requestCode = (authorization: string) =>
      app.handle(
        new Request('http://localhost/v1/account/deletion/step-up/request', {
          method: 'POST',
          headers: { Authorization: authorization },
        }),
      )

    const deleteAccount = (authorization: string, stepUpOtp?: string) =>
      app.handle(
        new Request('http://localhost/v1/account', {
          method: 'DELETE',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          ...(stepUpOtp === undefined ? {} : { body: JSON.stringify({ stepUpOtp }) }),
        }),
      )

    const rowsFor = (action: 'account-deletion' | 'recovery-phrase-change', email: string) =>
      db
        .select()
        .from(verification)
        .where(eq(verification.identifier, stepUpIdentifier(action, email)))

    describe('POST /v1/account/deletion/step-up/request', () => {
      it('returns 401 when not authenticated', async () => {
        const response = await app.handle(
          new Request('http://localhost/v1/account/deletion/step-up/request', { method: 'POST' }),
        )
        expect(response.status).toBe(401)
      })

      // The point of dropping the encryption route's trusted-device gate: trust
      // is only granted once an envelope is stored, so this user would otherwise
      // never be able to delete their account.
      it('sends a code to a user with no device and no encryption set up', async () => {
        const { email, auth: authorization } = await createPlainUser('no-e2ee')

        const response = await requestCode(authorization)

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        expect(sentEmails.map((e) => e.kind)).toEqual(['step-up-code'])
        expect(sentEmails[0]!.params).toMatchObject({ action: 'account-deletion', email })
        expect(await rowsFor('account-deletion', email)).toHaveLength(1)
      })

      it('files the code under the deletion action, not the recovery-phrase one', async () => {
        const { email, auth: authorization } = await createPlainUser('namespaced')

        await requestCode(authorization)

        expect(await rowsFor('recovery-phrase-change', email)).toHaveLength(0)
      })

      it('returns 429 on an immediate second request', async () => {
        const { auth: authorization } = await createPlainUser('cooldown')

        expect((await requestCode(authorization)).status).toBe(200)
        expect((await requestCode(authorization)).status).toBe(429)
      })

      it('refuses an anonymous account without minting or mailing', async () => {
        const { email, auth: authorization } = await createPlainUser('anon-request', { isAnonymous: true })

        const response = await requestCode(authorization)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('anonymous_account')
        expect(sentEmails).toHaveLength(0)
        expect(await rowsFor('account-deletion', email)).toHaveLength(0)
      })

      it('names the caller device when the session is bound to one', async () => {
        const deviceId = p('dev-named')
        const { userId, auth: authorization } = await createPlainUser('named', { deviceId })
        await db.insert(devicesTable).values({ id: deviceId, userId, name: 'Work Laptop', deviceType: 'normal' })

        await requestCode(authorization)

        expect(sentEmails[0]!.params).toMatchObject({ deviceName: 'Work Laptop' })
      })

      it('falls back to Unknown device for an unbound session', async () => {
        const { auth: authorization } = await createPlainUser('unbound')

        await requestCode(authorization)

        expect(sentEmails[0]!.params).toMatchObject({ deviceName: 'Unknown device' })
      })

      it('does not leak another account’s device name', async () => {
        const foreignDeviceId = p('dev-foreign')
        const other = await createPlainUser('owner')
        await db
          .insert(devicesTable)
          .values({ id: foreignDeviceId, userId: other.userId, name: 'Their Mac', deviceType: 'normal' })
        const { auth: authorization } = await createPlainUser('borrower', { deviceId: foreignDeviceId })

        await requestCode(authorization)

        expect(sentEmails[0]!.params).toMatchObject({ deviceName: 'Unknown device' })
      })
    })

    describe('DELETE /v1/account step-up gate', () => {
      it('refuses a request with no body at all, without 422ing', async () => {
        const { userId, auth: authorization } = await createPlainUser('no-body')

        const response = await deleteAccount(authorization)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_required')
        expect(await db.select().from(user).where(eq(user.id, userId))).toHaveLength(1)
      })

      it('refuses a wrong code and charges the attempt budget', async () => {
        const { userId, email, auth: authorization } = await createPlainUser('wrong')
        const code = await mintStepUpOtp(db, 'account-deletion', email)

        const response = await deleteAccount(authorization, '00000001')

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_invalid')
        expect((await rowsFor('account-deletion', email))[0]!.value).toBe(`${code}:1`)
        expect(await db.select().from(user).where(eq(user.id, userId))).toHaveLength(1)
      })

      // Same body as a wrong code: telling the two apart would reveal whether a
      // code is outstanding to someone holding only the session.
      it('answers an expired code exactly as it answers a wrong one', async () => {
        const { email, auth: authorization } = await createPlainUser('expired')
        const code = await mintStepUpOtp(db, 'account-deletion', email)
        await db
          .update(verification)
          .set({ expiresAt: new Date(Date.now() - 1000) })
          .where(eq(verification.identifier, stepUpIdentifier('account-deletion', email)))

        const response = await deleteAccount(authorization, code)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_invalid')
      })

      it('refuses a code minted for the recovery-phrase change, leaving it intact', async () => {
        const { userId, email, auth: authorization } = await createPlainUser('cross')
        const code = await mintStepUpOtp(db, 'recovery-phrase-change', email)

        const response = await deleteAccount(authorization, code)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_invalid')
        expect(await db.select().from(user).where(eq(user.id, userId))).toHaveLength(1)
        expect((await rowsFor('recovery-phrase-change', email))[0]!.value).toBe(`${code}:0`)
      })

      it('refuses an anonymous account even with a valid code', async () => {
        const { userId, email, auth: authorization } = await createPlainUser('anon-delete', { isAnonymous: true })
        const code = await mintStepUpOtp(db, 'account-deletion', email)

        const response = await deleteAccount(authorization, code)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('anonymous_account')
        expect(await db.select().from(user).where(eq(user.id, userId))).toHaveLength(1)
      })

      it('burns the code once the delete commits', async () => {
        const { userId, email, auth: authorization } = await createPlainUser('burn')
        const code = await mintStepUpOtp(db, 'account-deletion', email)

        expect((await deleteAccount(authorization, code)).status).toBe(204)

        expect(await db.select().from(user).where(eq(user.id, userId))).toHaveLength(0)
        expect(await rowsFor('account-deletion', email)).toHaveLength(0)
      })
    })
  })

  describe('POST /v1/account/devices/:id/revoke (canary proof)', () => {
    it('returns 401 without auth', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/account/devices/some-device/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      )
      expect(response.status).toBe(401)
    })

    it('returns 401 with invalid token', async () => {
      const response = await app.handle(
        new Request('http://localhost/v1/account/devices/some-device/revoke', {
          method: 'POST',
          headers: { Authorization: 'Bearer bogus-token', 'Content-Type': 'application/json' },
          body: '{}',
        }),
      )
      expect(response.status).toBe(401)
    })

    it('returns 400 when X-Device-ID header is missing', async () => {
      const userId = p('no-header-user')
      const token = p('no-header-token')
      await createUserSessionAndDevice(userId, token, p('caller-no-header'))
      await insertV2Metadata(userId)

      const response = await app.handle(revokeRequest(p('some-device'), token, { omitDeviceHeader: true }))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('X-Device-ID')
    })

    it('returns 403 when the proof is missing (E2EE active)', async () => {
      const userId = p('no-canary-user')
      const token = p('no-canary-token')
      const callerDeviceId = p('caller-no-canary')
      await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      const response = await app.handle(revokeRequest(p('target-device'), token, { callerDeviceId }))
      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.error).toContain('Challenge proof required')
    })

    it('returns 403 when the proof signature is invalid (forged)', async () => {
      const userId = p('bad-canary-user')
      const token = p('bad-canary-token')
      const callerDeviceId = p('caller-bad-canary')
      await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      const forgedKeypair = await generateSigningKeypair()
      const response = await app.handle(
        revokeRequest(p('target-device'), token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId, forgedKeypair),
        }),
      )
      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.error).toContain('Invalid challenge proof')
    })

    it('returns 403 when caller device is not trusted', async () => {
      const userId = p('untrusted-caller-user')
      const token = p('untrusted-caller-token')
      const callerDeviceId = p('caller-untrusted')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      // Mark the caller device as untrusted
      await db.update(devicesTable).set({ trusted: false }).where(eq(devicesTable.id, callerDeviceId))

      const targetDeviceId = p('target-untrusted-test')
      await db.insert(devicesTable).values({
        id: targetDeviceId,
        userId,
        name: 'Target Device',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      const response = await app.handle(
        revokeRequest(targetDeviceId, token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )
      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.error).toContain('Only trusted devices')
    })

    it('returns 204 and revokes device + deletes envelope (with canary proof)', async () => {
      const userId = p('revoke-user')
      const token = p('revoke-token')
      const callerDeviceId = p('caller-revoke')
      const deviceId = p('device-to-revoke')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'My Device',
        lastSeen: now,
        createdAt: now,
        trusted: true,
      })

      await db.insert(envelopesTable).values({
        deviceId,
        userId,
        wrappedCk: 'wrapped-key-data',
        updatedAt: now,
      })

      const response = await app.handle(
        revokeRequest(deviceId, token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )

      expect(response.status).toBe(204)

      const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(device.revokedAt).not.toBeNull()

      const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))
      expect(envelopes).toHaveLength(0)
    })

    it('does not revoke device belonging to different user', async () => {
      const userAId = p('user-a-revoke')
      const userBId = p('user-b-revoke')
      const tokenA = p('token-user-a')
      const callerDeviceA = p('caller-device-a')
      const deviceId = p('device-user-b')

      await createUserSessionAndDevice(userAId, tokenA, callerDeviceA)
      // User A has no encryption metadata — pre-encryption path

      const now = await createUserSessionAndDevice(userBId, p('token-user-b'), p('caller-device-b'))

      await db.insert(devicesTable).values({
        id: deviceId,
        userId: userBId,
        name: 'User B Device',
        lastSeen: now,
        createdAt: now,
        trusted: true,
      })

      const response = await app.handle(revokeRequest(deviceId, tokenA, { callerDeviceId: callerDeviceA }))

      // Returns 204 (idempotent) but device is NOT actually revoked
      expect(response.status).toBe(204)

      const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(device.trusted).toBe(true)
      expect(device.revokedAt).toBeNull()
    })

    it('returns 204 for non-existent device (idempotent)', async () => {
      const userId = p('revoke-nonexistent-user')
      const token = p('revoke-nonexistent-token')
      const callerDeviceId = p('caller-nonexist')
      await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      const response = await app.handle(
        revokeRequest(p('does-not-exist'), token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )

      expect(response.status).toBe(204)
    })

    it('returns 204 when revoking already-revoked device (preserves original revokedAt)', async () => {
      const userId = p('revoke-idempotent-user')
      const token = p('revoke-idempotent-token')
      const callerDeviceId = p('caller-idempotent')
      const deviceId = p('device-already-revoked')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Already Revoked',
        lastSeen: now,
        createdAt: now,
        trusted: true,
      })

      // First revoke
      const firstResponse = await app.handle(
        revokeRequest(deviceId, token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )
      expect(firstResponse.status).toBe(204)

      const [afterFirst] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      const originalRevokedAt = afterFirst.revokedAt

      // Second revoke — no-op because isNull(revokedAt) guard skips already-revoked devices
      const response = await app.handle(
        revokeRequest(deviceId, token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )

      expect(response.status).toBe(204)

      // Original revokedAt timestamp is preserved
      const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(device.revokedAt).toEqual(originalRevokedAt)
    })

    it('handles device with no envelope gracefully', async () => {
      const userId = p('revoke-no-envelope-user')
      const token = p('revoke-no-envelope-token')
      const callerDeviceId = p('caller-no-envelope')
      const deviceId = p('device-no-envelope')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)
      await insertV2Metadata(userId)

      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Pending Device',
        lastSeen: now,
        createdAt: now,
        trusted: false,
      })

      const response = await app.handle(
        revokeRequest(deviceId, token, {
          callerDeviceId,
          proof: await makeRevokeProof(userId, callerDeviceId),
        }),
      )

      expect(response.status).toBe(204)

      const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(device.revokedAt).not.toBeNull()

      const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))
      expect(envelopes).toHaveLength(0)
    })

    it('prevents full attack chain: stolen session cannot revoke devices to reset E2EE state', async () => {
      // Setup: user with 2 trusted devices, both with envelopes, E2EE fully active
      const userId = p('attack-chain-user')
      const token = p('attack-chain-token')
      const attackerDeviceId = p('attacker-device')
      const victimDevice1 = p('victim-device-1')
      const victimDevice2 = p('victim-device-2')
      const now = await createUserSessionAndDevice(userId, token, victimDevice1)
      await insertV2Metadata(userId)

      await db.insert(devicesTable).values({
        id: victimDevice2,
        userId,
        name: 'Victim Device 2',
        trusted: true,
        lastSeen: now,
        createdAt: now,
      })

      await db.insert(envelopesTable).values([
        { deviceId: victimDevice1, userId, wrappedCk: 'victim-ck-1', updatedAt: now },
        { deviceId: victimDevice2, userId, wrappedCk: 'victim-ck-2', updatedAt: now },
      ])

      // Attack step 1: Try to revoke device 1 without a challenge proof
      const attack1 = await app.handle(revokeRequest(victimDevice1, token, { callerDeviceId: victimDevice1 }))
      expect(attack1.status).toBe(403)

      // Attack step 2: Try to revoke device 2 with a forged proof (attacker's own key)
      const attack2 = await app.handle(
        revokeRequest(victimDevice2, token, {
          callerDeviceId: victimDevice1,
          proof: await makeRevokeProof(userId, victimDevice1, await generateSigningKeypair()),
        }),
      )
      expect(attack2.status).toBe(403)

      // Attack step 3: Try from an untrusted attacker device
      await db.insert(devicesTable).values({
        id: attackerDeviceId,
        userId,
        name: 'Attacker Device',
        trusted: false,
        lastSeen: now,
        createdAt: now,
      })
      const attack3 = await app.handle(
        revokeRequest(victimDevice1, token, {
          callerDeviceId: attackerDeviceId,
          proof: await makeRevokeProof(userId, attackerDeviceId),
        }),
      )
      expect(attack3.status).toBe(403)

      // Verify: both envelopes still intact, both devices still trusted
      const envelopes = await db.select().from(envelopesTable).where(eq(envelopesTable.userId, userId))
      expect(envelopes).toHaveLength(2)

      const [d1] = await db.select().from(devicesTable).where(eq(devicesTable.id, victimDevice1))
      expect(d1.trusted).toBe(true)
      expect(d1.revokedAt).toBeNull()

      const [d2] = await db.select().from(devicesTable).where(eq(devicesTable.id, victimDevice2))
      expect(d2.trusted).toBe(true)
      expect(d2.revokedAt).toBeNull()
    })

    it('returns 204 without canarySecret for pre-encryption user (no E2EE metadata)', async () => {
      const userId = p('pre-enc-user')
      const token = p('pre-enc-token')
      const callerDeviceId = p('caller-pre-enc')
      const deviceId = p('device-pre-enc')
      const now = await createUserSessionAndDevice(userId, token, callerDeviceId)

      // No encryption metadata inserted — pre-encryption user

      await db.insert(devicesTable).values({
        id: deviceId,
        userId,
        name: 'Pre-encryption Device',
        lastSeen: now,
        createdAt: now,
        trusted: false,
      })

      const response = await app.handle(revokeRequest(deviceId, token, { callerDeviceId }))

      expect(response.status).toBe(204)

      const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      expect(device.revokedAt).not.toBeNull()
    })
  })
})

// PGlite runs one query at a time, so only a real Postgres shows the delete and a SCIM link interleaving.
describe.skipIf(!postgresTestUrl)('DELETE /v1/account on Postgres', () => {
  let postgresDb: Awaited<ReturnType<typeof createPostgresTestDb>>
  let app: { handle: (request: Request) => Promise<Response> }

  beforeAll(async () => {
    postgresDb = await createPostgresTestDb()
    const routes = createAccountRoutes(
      createAuth(postgresDb.db),
      createTestSettings({ betterAuthSecret }),
      postgresDb.db,
      { notifications: {} as SecurityNotifications },
    )
    const elysia = new Elysia({ prefix: '/v1' }).use(routes)
    app = { handle: (request) => elysia.handle(request) }
  })
  afterAll(() => postgresDb.close())

  it('refuses an account a SCIM link attaches while the delete waits for it', async () => {
    const { db } = postgresDb
    const userId = crypto.randomUUID()
    const email = `${userId}@example.com`
    const token = crypto.randomUUID()
    await insertTestUsers(db, { id: userId, name: 'Linked', email, emailVerified: true })
    await db.insert(sessionTable).values({
      id: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3600 * 1000),
      token,
      createdAt: new Date(),
      updatedAt: new Date(),
      userId,
    })
    const [connection] = await db
      .insert(identityConnection)
      .values({ id: crypto.randomUUID(), orgId: getCurrentOrganizationId(), name: userId, scimConnectionId: userId })
      .returning()
    const [membership] = await db.select().from(orgMembership).where(eq(orgMembership.userId, userId))
    const code = await mintStepUpOtp(db, 'account-deletion', email)

    const { promise: linked, resolve: link } = Promise.withResolvers<void>()
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    // A SCIM create's reconcile, holding the source it added until it commits.
    const linking = db.transaction(async (tx) => {
      await tx.insert(membershipSource).values({
        id: crypto.randomUUID(),
        orgId: getCurrentOrganizationId(),
        membershipId: membership.id,
        kind: 'scim',
        identityConnectionId: connection.id,
      })
      link()
      await held
    })
    await linked
    const deleting = app.handle(
      new Request('http://localhost/v1/account', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${signToken(token)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ stepUpOtp: code }),
      }),
    )
    await waitForLockWaiters(db, 1)
    release()
    await linking

    const response = await deleting
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'ACCOUNT_IDP_MANAGED' })
    expect(await db.$count(user, eq(user.id, userId))).toBe(1)
  })
})
