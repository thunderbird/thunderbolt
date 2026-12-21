/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { insertTestUsers } from '@/test-utils/identity'
import { createAuth } from '@/auth/auth'
import { passkey as passkeyTable, session as sessionTable, user as userTable, verification } from '@/db/auth-schema'
import {
  challengeNoncesTable,
  encryptionMetadataTable,
  envelopesTable,
  orgEnvelopesTable,
  wrappedKeysTable,
} from '@/db/encryption-schema'
import { devicesTable } from '@/db/schema'
import { maxActiveDevicesPerUser } from '@/dal'
import { createTestDb, getSharedIsolatedTestDb } from '@/test-utils/db'
import { exportSigningPublicKey, generateSigningKeypair, signChallenge } from '@/test-utils/e2ee'
import { registerCliDevice } from '@/test-utils/cli-device'
import { createTestSettings } from '@/test-utils/settings'
import {
  deviceBindHkdfInfo,
  initialKeyId,
  legacyKeyId,
  encodeDeviceAttestationPayload,
  ecdsaSignAlgorithm,
} from '@shared/e2ee-types'
import { createHmac } from 'crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import type { SecurityNotifications } from '@/lib/security-notifications'
import { mintStepUpOtp, stepUpIdentifier, verifyStepUpOtp } from '@/lib/step-up-otp'
import { createAccountRoutes } from './account'
import { createDeviceApprovalSessionRoutes } from './device-approval-sessions'
import { createEncryptionRoutes, resetCliAndDropEnvelope } from './encryption'
import { createPowerSyncRoutes } from './powersync'

const baseUrl = 'http://localhost'

const betterAuthSecret = 'better-auth-secret-12345678901234567890'
const signToken = (token: string): string =>
  `${token}.${createHmac('sha256', betterAuthSecret).update(token).digest('base64')}`

const counterKey = Symbol.for('encryption-v2-test-runId')
;(globalThis as Record<symbol, number>)[counterKey] ??= 0

/**
 * The recovery slot: the phrase-derived hybrid public keys, the AK wrapped to
 * them, and the attestation over them (THU-865). The attestation is opaque to
 * the backend — it only stores and serves it, so a placeholder is faithful here.
 * Its signature is verified CLIENT-side, against a key derived from local key
 * material; see `shared/sync/crypto/canary.test.ts`.
 */
const recoverySlot = {
  recoveryEcdhPublicKey: 'recovery-ecdh-pk',
  recoveryMlkemPublicKey: 'recovery-mlkem-pk',
  recoveryWrappedAK: 'recovery-wrapped-ak',
  recoveryAttestation: 'recovery-attestation',
}

/** SHA-256 hex — matches the backend's hashCanarySecret (D1 possession anchor). */
const hashSecret = async (secret: string): Promise<string> => {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('')
}

describe('Encryption API (v2)', () => {
  let app: Pick<ReturnType<typeof createEncryptionRoutes>, 'handle'>
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let auth: ReturnType<typeof createAuth>
  /** Every security email the routes attempted, in order (THU-875). */
  let sentEmails: Array<{ kind: string; params: Record<string, unknown> }>
  let cleanup: () => Promise<void>
  let p: (id: string) => string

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

  /** Mint a step-up code server-side, exactly as `POST /encryption/step-up/request` does. */
  const mintStepUpCode = (userId: string): Promise<string> =>
    mintStepUpOtp(db, 'recovery-phrase-change', `${userId}@test.com`)

  /** Notifications are fired post-response via a floating promise — let it settle. */
  const flushNotifications = () => new Promise((resolve) => setTimeout(resolve, 0))

  const now = new Date()
  const expiresAt = new Date(now.getTime() + 3600 * 1000)

  const authHeaders = (token: string, deviceId?: string): Record<string, string> => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${signToken(token)}`,
    ...(deviceId ? { 'X-Device-ID': deviceId } : {}),
  })

  /**
   * `deviceId` binds the session to a device the way `POST /devices/me/bind`
   * does in production (THU-873). Every trust route resolves its caller from
   * `session.device_id`, so a test acting as a device must say which one; the
   * unbound form is itself a case worth exercising (403, fail-closed).
   */
  const createUserAndSession = async (userId: string, token: string, deviceId?: string) => {
    await insertTestUsers(db, {
      id: userId,
      name: 'Test User',
      email: `${userId}@test.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await db
      .insert(sessionTable)
      .values({ id: `session-${userId}`, expiresAt, token, createdAt: now, updatedAt: now, userId, deviceId })
  }

  /** Re-bind an existing test session — for flows that switch caller device mid-test. */
  const bindSession = async (userId: string, deviceId: string | null) =>
    db
      .update(sessionTable)
      .set({ deviceId })
      .where(eq(sessionTable.id, `session-${userId}`))

  const insertDevice = async (
    id: string,
    userId: string,
    options: {
      trusted?: boolean
      approvalPending?: boolean
      revokedAt?: Date
      keyless?: boolean
      /** A REAL base64 raw P-256 point — required by the bind handshake, which seals to it. */
      publicKey?: string
      deviceType?: 'normal' | 'bridge' | 'cli'
    } = {},
  ) => {
    const { trusted = false, approvalPending = !trusted, revokedAt, keyless = false, deviceType = 'normal' } = options
    await db.insert(devicesTable).values({
      id,
      userId,
      name: 'Test Device',
      trusted,
      approvalPending,
      // `keyless` mirrors a bridge (`registerBridgeDevice`) or a v1 device that
      // never published v2 keys: trusted, but no envelope can be built for it.
      publicKey: keyless ? null : (options.publicKey ?? 'pk-test'),
      mlkemPublicKey: keyless ? null : 'mlkem-pk-test',
      deviceType,
      lastSeen: now,
      createdAt: now,
      ...(revokedAt ? { revokedAt } : {}),
    })
  }

  const insertEnvelope = async (deviceId: string, userId: string, wrappedCk = 'wrapped-ak') => {
    await db.insert(envelopesTable).values({ deviceId, userId, wrappedCk, createdAt: now, updatedAt: now })
  }

  /** A device keypair as the client holds it: private half local, `raw` public half stored. */
  const createDeviceKeys = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
    return { privateKey: pair.privateKey, publicKeyBase64: Buffer.from(raw).toString('base64') }
  }

  /** The client half of the handshake (ships as `openBindNonce` in shared/sync/crypto/device-bind.ts). */
  const openSealed = async (
    privateKey: CryptoKey,
    sealed: { ephemeral_public_key: string; iv: string; ciphertext: string },
  ): Promise<string> => {
    const ephRaw = new Uint8Array(Buffer.from(sealed.ephemeral_public_key, 'base64'))
    const eph = await crypto.subtle.importKey('raw', ephRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: eph }, privateKey, 256)
    const hkdfKey = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
    const key = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: ephRaw as BufferSource,
        info: new TextEncoder().encode(deviceBindHkdfInfo),
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    )
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(Buffer.from(sealed.iv, 'base64')) },
      key,
      new Uint8Array(Buffer.from(sealed.ciphertext, 'base64')),
    )
    return new TextDecoder().decode(plaintext)
  }

  const insertWrappedKeyRow = async (userId: string, keyId: string, wrappedKey = `wrapped-${keyId}`) => {
    await db.insert(wrappedKeysTable).values({ userId, keyId, wrappedKey, createdAt: now, updatedAt: now })
  }

  /**
   * Insert a fully set-up v2 encryption_metadata row (scheme 2, with a signing
   * key and a recovery slot). `signingKeyNull` models a pre-flip v1 account,
   * which has neither a signing key nor a recovery slot.
   */
  const insertV2Metadata = async (
    userId: string,
    signingPublicKey: string,
    options: { schemeVersion?: 1 | 2; canarySecretHash?: string; signingKeyNull?: boolean } = {},
  ) => {
    const { schemeVersion = 2, canarySecretHash, signingKeyNull = false } = options
    await db.insert(encryptionMetadataTable).values({
      userId,
      canaryIv: 'iv-test',
      canaryCtext: 'ctext-test',
      canarySecretHash: canarySecretHash ?? null,
      signingPublicKey: signingKeyNull ? null : signingPublicKey,
      kdfSalt: 'salt-test',
      recoveryEcdhPublicKey: signingKeyNull ? null : recoverySlot.recoveryEcdhPublicKey,
      recoveryMlkemPublicKey: signingKeyNull ? null : recoverySlot.recoveryMlkemPublicKey,
      recoveryWrappedAk: signingKeyNull ? null : recoverySlot.recoveryWrappedAK,
      recoveryAttestation: signingKeyNull ? null : recoverySlot.recoveryAttestation,
      recoveryContinuity: signingKeyNull ? null : 'stored-seal',
      keyVersion: 1,
      primaryKeyId: initialKeyId,
      schemeVersion,
      createdAt: now,
    })
  }

  /** Issue a challenge nonce through the real endpoint, then sign it with the given keypair. */
  const proofFor = async (
    token: string,
    callerDeviceId: string,
    operation: 'approve' | 'deny' | 'rotate',
    keypair: CryptoKeyPair,
  ) => {
    const res = await app.handle(
      new Request(`${baseUrl}/encryption/challenge?operation=${operation}`, {
        headers: authHeaders(token, callerDeviceId),
      }),
    )
    expect(res.status).toBe(200)
    const { nonce } = await res.json()
    const signature = await signChallenge(keypair.privateKey, nonce, operation, callerDeviceId)
    return { signature, nonce, operation, deviceId: callerDeviceId }
  }

  const issueNonce = async (token: string, callerDeviceId: string, operation: string): Promise<string> => {
    const res = await app.handle(
      new Request(`${baseUrl}/encryption/challenge?operation=${operation}`, {
        headers: authHeaders(token, callerDeviceId),
      }),
    )
    expect(res.status).toBe(200)
    return (await res.json()).nonce
  }

  const deviceAttestationFor = async (keypair: CryptoKeyPair, deviceId: string) => {
    const [device] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
    return Buffer.from(
      await crypto.subtle.sign(
        ecdsaSignAlgorithm,
        keypair.privateKey,
        new Uint8Array(
          encodeDeviceAttestationPayload(device.userId, device.id, device.publicKey!, device.mlkemPublicKey!),
        ),
      ),
    ).toString('base64')
  }

  /** Real route rollbacks require committed fixtures, outside createTestDb's outer BEGIN. */
  const useCommittedDatabase = async () => {
    await cleanup()
    db = (await getSharedIsolatedTestDb()).db
    cleanup = async () => {
      await db.delete(userTable).where(eq(userTable.id, p('u')))
    }
    auth = createAuth(db)
    app = new Elysia().use(createEncryptionRoutes(auth, db, createTestSettings(), mockNotifications))
  }

  beforeEach(async () => {
    const rid = ++(globalThis as Record<symbol, number>)[counterKey]
    p = (id: string) => `v2-${rid}-${id}`
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    auth = createAuth(db)
    sentEmails = []
    app = new Elysia().use(createEncryptionRoutes(auth, db, createTestSettings(), mockNotifications))
  })

  afterEach(async () => {
    if (cleanup) {
      await cleanup()
    }
  })

  // ─── First-device bootstrap ─────────────────────────────────────────

  describe('POST /devices/:deviceId/envelope — first-device bootstrap', () => {
    it('sets up a v2 account atomically (metadata scheme 2 + wrapped key "0")', async () => {
      const keypair = await generateSigningKeypair()
      const signingPublicKey = await exportSigningPublicKey(keypair)
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            wrappedCK: 'wrapped-ak-boot',
            attestation: 'att',
            canaryIv: 'boot-iv',
            canaryCtext: 'boot-ctext',
            signingPublicKey,
            kdfSalt: 'boot-salt',
            wrappedKeys: [{ keyId: initialKeyId, wrappedKey: 'wrapped-dek-0' }],
            ...recoverySlot,
          }),
        }),
      )

      expect(response.status).toBe(200)
      expect((await response.json()).trusted).toBe(true)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.schemeVersion).toBe(2)
      expect(metadata.signingPublicKey).toBe(signingPublicKey)
      expect(metadata.kdfSalt).toBe('boot-salt')
      expect(metadata.recoveryEcdhPublicKey).toBe(recoverySlot.recoveryEcdhPublicKey)
      expect(metadata.recoveryMlkemPublicKey).toBe(recoverySlot.recoveryMlkemPublicKey)
      expect(metadata.recoveryWrappedAk).toBe(recoverySlot.recoveryWrappedAK)
      const [key] = await db
        .select()
        .from(wrappedKeysTable)
        .where(eq(wrappedKeysTable.userId, p('u')))
      expect(key.keyId).toBe(initialKeyId)
    })

    it('stores the recovery continuity seal and serves it with the metadata', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))
      const bootstrap = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            wrappedCK: 'wrapped-ak-boot',
            attestation: 'att',
            canaryIv: 'boot-iv',
            canaryCtext: 'boot-ctext',
            signingPublicKey: await exportSigningPublicKey(keypair),
            kdfSalt: 'boot-salt',
            wrappedKeys: [{ keyId: initialKeyId, wrappedKey: 'wrapped-dek-0' }],
            ...recoverySlot,
            recoveryContinuity: 'boot-seal',
          }),
        }),
      )
      expect(bootstrap.status).toBe(200)

      const metadata = await app.handle(
        new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect((await metadata.json()).recovery_continuity).toBe('boot-seal')
    })

    it('rejects bootstrap without a wrapped key for the primary key_id "0"', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            wrappedCK: 'wrapped-ak',
            attestation: 'att',
            canaryIv: 'iv',
            canaryCtext: 'ctext',
            signingPublicKey: await exportSigningPublicKey(keypair),
            kdfSalt: 'salt',
            wrappedKeys: [{ keyId: 'ws1', wrappedKey: 'wrapped-ws' }],
            ...recoverySlot,
          }),
        }),
      )

      expect(response.status).toBe(400)
      expect((await response.json()).error).toContain(initialKeyId)
    })

    it('rejects bootstrap carrying an EXTRA key_id alongside "0" (mint paths are exact-set)', async () => {
      // Bootstrap mints, so an extra id would enter the keyring un-vetted —
      // including one crafted to collide with a later allocation (THU-871).
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            wrappedCK: 'wrapped-ak',
            attestation: 'att',
            canaryIv: 'iv',
            canaryCtext: 'ctext',
            signingPublicKey: await exportSigningPublicKey(keypair),
            kdfSalt: 'salt',
            wrappedKeys: [
              { keyId: initialKeyId, wrappedKey: 'wrapped-0' },
              { keyId: '10000000000000000', wrappedKey: 'planted' },
            ],
            ...recoverySlot,
          }),
        }),
      )

      expect(response.status).toBe(400)
      const keys = await db
        .select()
        .from(wrappedKeysTable)
        .where(eq(wrappedKeysTable.userId, p('u')))
      expect(keys).toHaveLength(0)
    })

    it.each([
      ['the whole recovery slot', {}],
      ['recoveryEcdhPublicKey', { recoveryMlkemPublicKey: 'm', recoveryWrappedAK: 'w', recoveryAttestation: 'a' }],
      ['recoveryMlkemPublicKey', { recoveryEcdhPublicKey: 'e', recoveryWrappedAK: 'w', recoveryAttestation: 'a' }],
      ['recoveryWrappedAK', { recoveryEcdhPublicKey: 'e', recoveryMlkemPublicKey: 'm', recoveryAttestation: 'a' }],
      ['recoveryAttestation', { recoveryEcdhPublicKey: 'e', recoveryMlkemPublicKey: 'm', recoveryWrappedAK: 'w' }],
    ])('rejects bootstrap missing %s — no account may exist without a usable recovery slot', async (_label, slot) => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            wrappedCK: 'wrapped-ak',
            attestation: 'att',
            canaryIv: 'iv',
            canaryCtext: 'ctext',
            signingPublicKey: await exportSigningPublicKey(keypair),
            kdfSalt: 'salt',
            wrappedKeys: [{ keyId: initialKeyId, wrappedKey: 'wrapped-dek-0' }],
            ...slot,
          }),
        }),
      )

      expect(response.status).toBe(400)
      expect((await response.json()).error).toContain('recoveryEcdhPublicKey')

      // Nothing half-configured was written.
      const rows = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(rows).toHaveLength(0)
    })

    it('rejects bootstrap when metadata already exists without a proof', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({ wrappedCK: 'wrapped-ak', attestation: 'att' }),
        }),
      )

      expect(response.status).toBe(403)
      expect((await response.json()).error).toBe('Challenge proof required for device approval')
    })
  })

  // ─── Approve via challenge signature ────────────────────────────────

  describe('POST /devices/:deviceId/envelope — approval (challenge proof)', () => {
    it('rejects a confirmed tuple after the pending row keys change, preserving pending state', async () => {
      await useCommittedDatabase()
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'))
      const [target] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('target')))
      const attestation = Buffer.from(
        await crypto.subtle.sign(
          ecdsaSignAlgorithm,
          keypair.privateKey,
          new Uint8Array(encodeDeviceAttestationPayload(p('u'), target.id, target.publicKey!, target.mlkemPublicKey!)),
        ),
      ).toString('base64')
      await db.update(devicesTable).set({ publicKey: 'replacement-key' }).where(eq(devicesTable.id, target.id))
      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${target.id}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'target-ak', attestation, proof }),
        }),
      )
      expect(response.status).toBe(409)
      expect((await response.json()).error).toBe('Device approval attestation does not match the current device tuple')
      expect((await db.select().from(devicesTable).where(eq(devicesTable.id, target.id)))[0].trusted).toBe(false)
      expect(await db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, target.id))).toEqual([])
    })
    it('approves a pending device with an approve proof and matching recipient attestation', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            wrappedCK: 'target-ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof,
          }),
        }),
      )

      expect(response.status).toBe(200)
      const [target] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('target')))
      expect(target.trusted).toBe(true)
    })

    it('rejects approval when the signature is forged (wrong keypair)', async () => {
      const realKeypair = await generateSigningKeypair()
      const attackerKeypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(realKeypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'))

      // Signed with the attacker's key, not the account signing key.
      const proof = await proofFor(p('tok'), p('caller'), 'approve', attackerKeypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'target-ak', attestation: 'att', proof }),
        }),
      )

      expect(response.status).toBe(403)
      expect((await response.json()).error).toBe('Invalid challenge proof')
    })

    it('rejects a pre-flip v1 account (null signing key) fail-closed', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair), { schemeVersion: 1, signingKeyNull: true })
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'target-ak', attestation: 'att', proof }),
        }),
      )

      expect(response.status).toBe(403)
    })

    // These four cover guards that lost their route-level tests when the v1
    // suite was trimmed. Each guard is still live in `encryption.ts`; without
    // these, nothing fails if one is removed.

    it('refuses to overwrite an already-trusted device envelope (409)', async () => {
      // `encryption.ts:655`. The envelope carries the AK, so letting one trusted
      // device rewrite another's would hand the target a key of the caller's
      // choosing — approval is a one-way transition, not a rewrite.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'), { trusted: true })
      await insertEnvelope(p('target'), p('u'), 'original-ak')

      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'attacker-ak', attestation: 'att', proof }),
        }),
      )

      expect(response.status).toBe(409)
      expect((await response.json()).error).toBe('Cannot overwrite envelope of an already-trusted device')
      const [envelope] = await db
        .select()
        .from(envelopesTable)
        .where(eq(envelopesTable.deviceId, p('target')))
      expect(envelope.wrappedCk).toBe('original-ak')
    })

    it('enforces the device cap when approving another device', async () => {
      // The cap is checked on the untrusted → trusted transition, so
      // registration can exceed it but approving a different device cannot.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      for (let i = 0; i < maxActiveDevicesPerUser; i++) {
        await insertDevice(p(`trusted-${i}`), p('u'), { trusted: true })
      }
      await bindSession(p('u'), p('trusted-0'))
      await insertEnvelope(p('trusted-0'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('trusted-0'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('trusted-0')),
          body: JSON.stringify({
            wrappedCK: 'target-ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof,
          }),
        }),
      )

      expect(response.status).toBe(403)
      expect((await response.json()).error).toContain('Device limit reached')
      // No post-hoc DB assertion here: the route signals the cap by THROWING
      // inside its transaction, and this harness shares that transaction with
      // the test, so the rollback takes the fixtures with it. The 403 is the
      // observable — `allows approval one below the cap` is what proves the
      // check is a real boundary rather than a blanket refusal.
    })

    it('allows approval one below the cap', async () => {
      // The other half of the boundary — without it, a cap of zero also passes
      // the test above.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      for (let i = 0; i < maxActiveDevicesPerUser - 1; i++) {
        await insertDevice(p(`trusted-${i}`), p('u'), { trusted: true })
      }
      await bindSession(p('u'), p('trusted-0'))
      await insertEnvelope(p('trusted-0'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('trusted-0'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('trusted-0')),
          body: JSON.stringify({
            wrappedCK: 'target-ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof,
          }),
        }),
      )

      expect(response.status).toBe(200)
    })

    it('approves another device when bridge rows fill the rest of the cap', async () => {
      // Any account credential can add a bridge row, so bridges must not use up approval slots.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('trusted-0'), p('u'), { trusted: true })
      await db.insert(devicesTable).values(
        Array.from({ length: maxActiveDevicesPerUser - 1 }, (_, i) => ({
          id: p(`bridge-${i}`),
          userId: p('u'),
          name: 'Bridge',
          trusted: true,
          deviceType: 'bridge' as const,
          lastSeen: now,
          createdAt: now,
        })),
      )
      await bindSession(p('u'), p('trusted-0'))
      await insertEnvelope(p('trusted-0'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('trusted-0'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('trusted-0')),
          body: JSON.stringify({
            wrappedCK: 'target-ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof,
          }),
        }),
      )

      expect(response.status).toBe(200)
    })

    it('allows a trusted device to re-key its own envelope even at the cap', async () => {
      // Re-key is not a state transition, so the cap must not block it —
      // otherwise a full account could never rotate.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      for (let i = 0; i < maxActiveDevicesPerUser; i++) {
        await insertDevice(p(`trusted-${i}`), p('u'), { trusted: true })
      }
      await bindSession(p('u'), p('trusted-0'))
      await insertEnvelope(p('trusted-0'), p('u'), 'old-ak')

      const proof = await proofFor(p('tok'), p('trusted-0'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('trusted-0')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('trusted-0')),
          body: JSON.stringify({ wrappedCK: 'rotated-ak', attestation: 'att', proof }),
        }),
      )

      expect(response.status).toBe(200)
      const [envelope] = await db
        .select()
        .from(envelopesTable)
        .where(eq(envelopesTable.deviceId, p('trusted-0')))
      expect(envelope.wrappedCk).toBe('rotated-ak')
    })

    it('lets a pending device recover itself at the cap', async () => {
      // The lost devices still count and only a trusted device can revoke
      // them, so the cap would lock the user out of their own account.
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('target'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      for (let i = 0; i < maxActiveDevicesPerUser; i++) {
        await insertDevice(p(`lost-${i}`), p('u'), { trusted: true })
      }
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('target'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('target')),
          body: JSON.stringify({ wrappedCK: 'self-ak', attestation: 'att', proof }),
        }),
      )

      expect(response.status).toBe(200)
      const [target] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('target')))
      expect(target).toMatchObject({ trusted: true, approvalPending: false })
    })
  })

  // ─── GET /encryption/challenge ──────────────────────────────────────

  describe('GET /encryption/challenge', () => {
    it('issues a single-use nonce bound to (user, operation, device)', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=approve`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(typeof body.nonce).toBe('string')
      expect(typeof body.expires_at).toBe('string')

      const [row] = await db.select().from(challengeNoncesTable).where(eq(challengeNoncesTable.nonce, body.nonce))
      expect(row.operation).toBe('approve')
      expect(row.deviceId).toBe(p('d'))
      expect(row.consumed).toBe(false)
    })

    it('rejects an unknown operation', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true })
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=bogus`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(res.status).toBe(400)
    })

    it('rejects a missing X-Device-ID header', async () => {
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=approve`, { headers: authHeaders(p('tok')) }),
      )
      expect(res.status).toBe(400)
    })

    it('nonce consumes exactly once (replay is rejected)', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('t1'), p('u'))
      await insertDevice(p('t2'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const first = await app.handle(
        new Request(`${baseUrl}/devices/${p('t1')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'ak1', attestation: await deviceAttestationFor(keypair, p('t1')), proof }),
        }),
      )
      expect(first.status).toBe(200)

      // Reuse the same proof/nonce on another device — must fail (nonce already consumed).
      const replay = await app.handle(
        new Request(`${baseUrl}/devices/${p('t2')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ wrappedCK: 'ak2', attestation: 'att', proof }),
        }),
      )
      expect(replay.status).toBe(403)
    })
  })

  // ─── Wrapped-DEK keyring ────────────────────────────────────────────

  describe('GET /encryption/keys', () => {
    it('returns the full keyring for a non-revoked device', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true })
      await insertWrappedKeyRow(p('u'), initialKeyId)
      await insertWrappedKeyRow(p('u'), legacyKeyId)

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/keys`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(res.status).toBe(200)
      const keys = (await res.json()).keys as Array<{ key_id: string }>
      expect(keys.map((k) => k.key_id).sort()).toEqual([initialKeyId, legacyKeyId].sort())
    })

    it('rejects a revoked device (403)', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true, revokedAt: now })
      await insertWrappedKeyRow(p('u'), initialKeyId)

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/keys`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(res.status).toBe(403)
    })

    it('returns one wrapped key and 404 for an unknown key_id', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true })
      await insertWrappedKeyRow(p('u'), initialKeyId, 'the-wrapped-dek')

      const ok = await app.handle(
        new Request(`${baseUrl}/encryption/keys/${initialKeyId}`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(ok.status).toBe(200)
      expect((await ok.json()).wrapped_key).toBe('the-wrapped-dek')

      const missing = await app.handle(
        new Request(`${baseUrl}/encryption/keys/does-not-exist`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(missing.status).toBe(404)
    })

    /**
     * THU-871 removed the standalone mint route. A DEK is minted only as part of
     * an AK rotation (`newPrimaryKey` on POST /encryption/rotate), so that the
     * mint is atomic with the rotation, is always wrapped under the AK being
     * installed, and is not reachable as a cheap endpoint for planting rows.
     */
    it('has no POST mint route — minting happens only inside an AK rotation', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/keys`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({
            keyId: '1',
            wrappedKey: 'w',
            setPrimary: true,
            proof: await proofFor(p('tok'), p('d'), 'rotate', keypair),
          }),
        }),
      )
      expect(res.status).toBe(404)

      const keys = await db
        .select()
        .from(wrappedKeysTable)
        .where(eq(wrappedKeysTable.userId, p('u')))
      expect(keys).toHaveLength(0)
    })
  })

  // ─── AK rotation ────────────────────────────────────────────────────

  describe('POST /devices/me/cancel-pending', () => {
    const pendingFlag = async (deviceId: string) => {
      const [row] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      return row.approvalPending
    }

    const cancel = (deviceId: string, body?: { pendingSince?: string }) =>
      app.handle(
        new Request(`${baseUrl}/devices/me/cancel-pending`, {
          method: 'POST',
          headers: authHeaders(p('tok'), deviceId),
          body: JSON.stringify(body ?? {}),
        }),
      )

    it('cancels the pending request when the token matches', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const res = await cancel(p('d'), { pendingSince: now.toISOString() })

      expect(res.status).toBe(204)
      expect(await pendingFlag(p('d'))).toBe(false)
    })

    it('rejects a pendingSince that is not a date, instead of 500ing on it', async () => {
      // The value goes straight into `new Date(...)` and on to the query, so a
      // free-form string used to reach Postgres as an Invalid Date.
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const res = await cancel(p('d'), { pendingSince: 'not-a-date' })

      expect(res.status).toBe(422)
      expect(await pendingFlag(p('d'))).toBe(true)
    })

    it('leaves a newer pending request alone when the token is stale', async () => {
      // Regression: the cancel is fired without awaiting it, so a slow one used
      // to land after the user retried and wipe the FRESH request — the retry
      // vanished and the approving device showed "Request denied".
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))
      const staleToken = new Date(now.getTime() - 60_000).toISOString()

      const res = await cancel(p('d'), { pendingSince: staleToken })

      expect(res.status).toBe(409)
      expect(await pendingFlag(p('d'))).toBe(true)
    })

    it('cancels unconditionally when no token is supplied', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'))

      const res = await cancel(p('d'))

      expect(res.status).toBe(204)
      expect(await pendingFlag(p('d'))).toBe(false)
    })

    it('returns the pendingSince token on registration', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))

      const res = await app.handle(
        new Request(`${baseUrl}/devices`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({ deviceId: p('d'), publicKey: 'pk', mlkemPublicKey: 'mlkem-pk' }),
        }),
      )

      expect(res.status).toBe(200)
      const registered = (await res.json()) as { trusted: boolean; pendingSince?: string }
      expect(registered.trusted).toBe(false)
      expect(registered.pendingSince).toBeTruthy()

      // The freshly-issued token cancels; a stale one does not.
      expect((await cancel(p('d'), { pendingSince: registered.pendingSince })).status).toBe(204)
    })
  })

  describe('GET /encryption/envelope-targets', () => {
    it('returns exactly the devices a rotation must cover, with their public keys', async () => {
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertDevice(p('peer'), p('u'), { trusted: true })
      // Excluded: cannot hold an envelope, or must not receive the new AK.
      await insertDevice(p('bridge'), p('u'), { trusted: true, keyless: true })
      await insertDevice(p('pending'), p('u'), { trusted: false })
      await insertDevice(p('revoked'), p('u'), { trusted: true, revokedAt: now })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/envelope-targets`, { headers: authHeaders(p('tok'), p('caller')) }),
      )

      expect(res.status).toBe(200)
      const { devices } = (await res.json()) as {
        devices: Array<{ device_id: string; public_key: string; mlkem_public_key: string }>
      }
      expect(devices.map((device) => device.device_id).sort()).toEqual([p('caller'), p('peer')].sort())
      expect(devices[0].public_key).toBe('pk-test')
      expect(devices[0].mlkem_public_key).toBe('mlkem-pk-test')
    })

    it('rejects a revoked caller', async () => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true, revokedAt: now })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/envelope-targets`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(res.status).toBe(403)
    })
  })

  describe('POST /encryption/rotate', () => {
    const setupRotatable = async (keyIds: string[]) => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      for (const keyId of keyIds) {
        await insertWrappedKeyRow(p('u'), keyId)
      }
      return keypair
    }

    const rotateBody = async (keypair: CryptoKeyPair, keyIds: string[]) => ({
      proof: await proofFor(p('tok'), p('caller'), 'rotate', keypair),
      envelopes: [{ deviceId: p('caller'), wrappedCK: 'new-ak', attestation: 'att' }],
      wrappedKeys: keyIds.map((keyId) => ({ keyId, wrappedKey: `rewrapped-${keyId}` })),
      canaryIv: 'new-iv',
      canaryCtext: 'new-ctext',
      signingPublicKey: await exportSigningPublicKey(keypair),
      kdfSalt: 'new-salt',
      ...recoverySlot,
    })

    it('re-wraps the full keyring and bumps key_version', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await rotateBody(keypair, [initialKeyId])),
        }),
      )
      expect(res.status).toBe(200)
      expect((await res.json()).key_version).toBe(2)

      const [key] = await db
        .select()
        .from(wrappedKeysTable)
        .where(and(eq(wrappedKeysTable.userId, p('u')), eq(wrappedKeysTable.keyId, initialKeyId)))
      expect(key.wrappedKey).toBe(`rewrapped-${initialKeyId}`)
    })

    it('rotates an account that self-recovery took past the device cap', async () => {
      // The envelope array has no fixed bound; coverage alone sizes it.
      const keypair = await setupRotatable([initialKeyId])
      const otherIds = Array.from({ length: maxActiveDevicesPerUser }, (_, i) => p(`other-${i}`))
      for (const id of otherIds) {
        await insertDevice(id, p('u'), { trusted: true })
      }
      const body = await rotateBody(keypair, [initialKeyId])
      const envelopes = [p('caller'), ...otherIds].map((deviceId) => ({
        deviceId,
        wrappedCK: 'new-ak',
        attestation: 'att',
      }))

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ ...body, envelopes }),
        }),
      )

      expect(res.status).toBe(200)
    })

    /**
     * `newPrimaryKey` is the ONLY way a key_id enters an established keyring
     * (THU-871), so these tests police the exact shape of that door. The
     * standalone mint route is gone; loosening `wrappedKeys` to tolerate extra
     * ids instead of using this dedicated field would hand back the same
     * row-planting capability through a different entry point.
     */
    describe('newPrimaryKey (the folded DEK mint)', () => {
      it('mints the new DEK and makes it primary, in the same transaction', async () => {
        const keypair = await setupRotatable([initialKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              ...(await rotateBody(keypair, [initialKeyId])),
              newPrimaryKey: { keyId: '1', wrappedKey: 'minted-under-new-ak' },
            }),
          }),
        )
        expect(res.status).toBe(200)

        const [minted] = await db
          .select()
          .from(wrappedKeysTable)
          .where(and(eq(wrappedKeysTable.userId, p('u')), eq(wrappedKeysTable.keyId, '1')))
        expect(minted.wrappedKey).toBe('minted-under-new-ak')
        const [metadata] = await db
          .select()
          .from(encryptionMetadataTable)
          .where(eq(encryptionMetadataTable.userId, p('u')))
        expect(metadata.primaryKeyId).toBe('1')
      })

      it('rejects a key_id that already exists, instead of silently discarding the mint', async () => {
        // THE collision (THU-871). This used to SUCCEED: `ON CONFLICT DO NOTHING`
        // dropped the freshly minted DEK, the route still answered 200, and the
        // primary pointer moved onto the pre-existing row — so the client
        // encrypted under a key the server did not hold, permanently.
        //
        // The rejection also rolls the whole rotation back, but that is not
        // assertable here: `createTestDb` is the BEGIN/ROLLBACK singleton, so the
        // route's rollback unwinds this test's own wrapping transaction along
        // with it. `attacks/dek-mint-collision.spec.ts` carries the
        // "primary unmoved, existing wrapping intact" claim against real Postgres.
        const keypair = await setupRotatable([initialKeyId, '1'])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              ...(await rotateBody(keypair, [initialKeyId, '1'])),
              newPrimaryKey: { keyId: '1', wrappedKey: 'would-have-been-discarded' },
            }),
          }),
        )
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain("'1' already exists")
      })

      it('rejects the same key_id smuggled into wrappedKeys as well', async () => {
        const keypair = await setupRotatable([initialKeyId])
        const body = await rotateBody(keypair, [initialKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              ...body,
              wrappedKeys: [...body.wrappedKeys, { keyId: '1', wrappedKey: 'w' }],
              newPrimaryKey: { keyId: '1', wrappedKey: 'w' },
            }),
          }),
        )
        // Caught as an unknown key_id in wrappedKeys — the strict set equality
        // that keeps the planting door shut.
        expect(res.status).toBe(400)
      })

      it('rejects a key_id outside the mintable grammar (422)', async () => {
        const keypair = await setupRotatable([initialKeyId])
        // 17 digits: `max + 1 === max` under IEEE-754, which is what made the
        // collision reachable in the first place.
        // '1000000000000000' is 16 digits — exactly what a grammar-filtered
        // `max + 1` produced once a row claimed '9'.repeat(15), which is how
        // that allocator shape blocked every revocation.
        for (const keyId of ['1000000000000000', '10000000000000000', '01', legacyKeyId, 'ws1', '1e+21']) {
          const res = await app.handle(
            new Request(`${baseUrl}/encryption/rotate`, {
              method: 'POST',
              headers: authHeaders(p('tok'), p('caller')),
              body: JSON.stringify({
                ...(await rotateBody(keypair, [initialKeyId])),
                newPrimaryKey: { keyId, wrappedKey: 'w' },
              }),
            }),
          )
          expect(res.status).toBe(422)
        }
      })

      it('is optional — a phrase change rotates the AK without minting', async () => {
        const keypair = await setupRotatable([initialKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(await rotateBody(keypair, [initialKeyId])),
          }),
        )
        expect(res.status).toBe(200)

        const keys = await db
          .select()
          .from(wrappedKeysTable)
          .where(eq(wrappedKeysTable.userId, p('u')))
        expect(keys.map((key) => key.keyId)).toEqual([initialKeyId])
      })

      it('mints alongside the "v1" slot — a migrated account\'s first revocation', async () => {
        // The combination a migrated user hits the first time they revoke a
        // device: the keyring carries the absorbed legacy slot AND the rotation
        // mints a new primary. `"v1"` is deliberately OUTSIDE the mintable
        // grammar, so this pins that excluding it from minting never excluded it
        // from being re-wrapped — the v1 slot must survive the rotation intact
        // while the new primary lands beside it.
        const keypair = await setupRotatable([initialKeyId, legacyKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              ...(await rotateBody(keypair, [initialKeyId, legacyKeyId])),
              newPrimaryKey: { keyId: '1', wrappedKey: 'minted-under-new-ak' },
            }),
          }),
        )
        expect(res.status).toBe(200)

        const keys = await db
          .select()
          .from(wrappedKeysTable)
          .where(eq(wrappedKeysTable.userId, p('u')))
        expect(keys.map((key) => key.keyId).sort()).toEqual([initialKeyId, '1', legacyKeyId].sort())
        // The legacy slot was re-wrapped under the new AK, not dropped or skipped.
        expect(keys.find((key) => key.keyId === legacyKeyId)?.wrappedKey).toBe(`rewrapped-${legacyKeyId}`)
        expect(keys.find((key) => key.keyId === '1')?.wrappedKey).toBe('minted-under-new-ak')
        const [metadata] = await db
          .select()
          .from(encryptionMetadataTable)
          .where(eq(encryptionMetadataTable.userId, p('u')))
        expect(metadata.primaryKeyId).toBe('1')
      })

      it('still re-wraps a pre-existing out-of-grammar key_id (poisoned accounts must stay rotatable)', async () => {
        // The re-wrap path is DELIBERATELY permissive about existing ids: an
        // account may already carry a planted row, and rejecting it here would
        // make that account permanently unrotatable — the freeze this ticket
        // fixes. The grammar is enforced only where an id is minted.
        const planted = '10000000000000000'
        const keypair = await setupRotatable([initialKeyId, planted])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              ...(await rotateBody(keypair, [initialKeyId, planted])),
              newPrimaryKey: { keyId: '1', wrappedKey: 'minted' },
            }),
          }),
        )
        expect(res.status).toBe(200)

        const [row] = await db
          .select()
          .from(wrappedKeysTable)
          .where(and(eq(wrappedKeysTable.userId, p('u')), eq(wrappedKeysTable.keyId, planted)))
        expect(row.wrappedKey).toBe(`rewrapped-${planted}`)
      })
    })

    it('does not require an envelope for a trusted keyless device (bridge)', async () => {
      // Regression: coverage used to demand an envelope for EVERY trusted device.
      // A bridge has no public keys, so the client cannot wrap one — every
      // rotation and upgrade on such an account failed with 400 forever.
      const keypair = await setupRotatable([initialKeyId])
      await insertDevice(p('bridge'), p('u'), { trusted: true, keyless: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await rotateBody(keypair, [initialKeyId])),
        }),
      )

      expect(res.status).toBe(200)
    })

    it('still requires an envelope for a trusted device that has keys', async () => {
      const keypair = await setupRotatable([initialKeyId])
      await insertDevice(p('peer'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await rotateBody(keypair, [initialKeyId])),
        }),
      )

      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain(p('peer'))
    })

    it('re-covers the "v1" slot on an absorbed account (N5)', async () => {
      const keypair = await setupRotatable([initialKeyId, legacyKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await rotateBody(keypair, [initialKeyId, legacyKeyId])),
        }),
      )
      expect(res.status).toBe(200)

      const [v1] = await db
        .select()
        .from(wrappedKeysTable)
        .where(and(eq(wrappedKeysTable.userId, p('u')), eq(wrappedKeysTable.keyId, legacyKeyId)))
      expect(v1.wrappedKey).toBe(`rewrapped-${legacyKeyId}`)
    })

    it('rejects a keyring missing an existing key_id (coverage validation)', async () => {
      const keypair = await setupRotatable([initialKeyId, legacyKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await rotateBody(keypair, [initialKeyId])), // omits "v1"
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain(legacyKeyId)
    })

    it('rejects envelopes missing a trusted device (coverage validation)', async () => {
      const keypair = await setupRotatable([initialKeyId])
      await insertDevice(p('other'), p('u'), { trusted: true })
      await insertEnvelope(p('other'), p('u'))

      const body = await rotateBody(keypair, [initialKeyId]) // envelopes only cover caller, not "other"
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(body),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('Missing expected envelope recipients')
    })

    it('re-anchors the recovery slot to the same phrase on a silent rotation', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ ...body, recoveryWrappedAK: 'recovery-wrapped-new-ak' }),
        }),
      )
      expect(res.status).toBe(200)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryEcdhPublicKey).toBe(recoverySlot.recoveryEcdhPublicKey)
      expect(metadata.recoveryWrappedAk).toBe('recovery-wrapped-new-ak')
    })

    it('keeps the stored continuity seal on a silent rotation, whatever the body carries', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ ...body, recoveryContinuity: 'replacement-seal' }),
        }),
      )
      expect(res.status).toBe(200)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryContinuity).toBe('stored-seal')
    })

    it.each([
      ['the new seal', 'fresh-seal', 'fresh-seal'],
      ['no seal', undefined, null],
    ])('stores %s on a phrase change', async (_label, sent, stored) => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const otp = await mintStepUpCode(p('u'))
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            ...body,
            stepUpOtp: otp,
            recoveryEcdhPublicKey: 'fresh-phrase-ecdh',
            recoveryContinuity: sent,
          }),
        }),
      )
      expect(res.status).toBe(200)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryContinuity).toBe(stored)
    })

    it('accepts CHANGED recovery public keys WITH a valid step-up code — an explicit phrase change (THU-875)', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const otp = await mintStepUpCode(p('u'))
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            ...body,
            stepUpOtp: otp,
            recoveryEcdhPublicKey: 'fresh-phrase-ecdh',
            recoveryMlkemPublicKey: 'fresh-phrase-mlkem',
            recoveryWrappedAK: 'fresh-phrase-wrapped-ak',
          }),
        }),
      )
      expect(res.status).toBe(200)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryEcdhPublicKey).toBe('fresh-phrase-ecdh')
      expect(metadata.recoveryMlkemPublicKey).toBe('fresh-phrase-mlkem')
      expect(metadata.recoveryWrappedAk).toBe('fresh-phrase-wrapped-ak')

      // The commit notified out-of-band and consumed the code.
      await flushNotifications()
      expect(sentEmails.map((e) => e.kind)).toContain('recovery-phrase-changed')
    })

    it('refuses CHANGED recovery keys without a step-up code — and nothing moves (THU-875)', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ ...body, recoveryEcdhPublicKey: 'attacker-ecdh' }),
        }),
      )
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe('step_up_required')

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryEcdhPublicKey).not.toBe('attacker-ecdh')
      expect(sentEmails).toEqual([])
    })

    it('refuses a wrong step-up code (THU-875)', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      await mintStepUpCode(p('u'))
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ ...body, stepUpOtp: '00000000', recoveryEcdhPublicKey: 'attacker-ecdh' }),
        }),
      )
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe('step_up_invalid')
    })

    it('consumes the step-up code on commit — replay is refused (THU-875)', async () => {
      const keypair = await setupRotatable([initialKeyId])
      const body = await rotateBody(keypair, [initialKeyId])
      const otp = await mintStepUpCode(p('u'))
      const first = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            ...body,
            stepUpOtp: otp,
            recoveryEcdhPublicKey: 'fresh-phrase-ecdh',
          }),
        }),
      )
      expect(first.status).toBe(200)

      // Second phrase change re-using the consumed code must be refused.
      const retryBody = await rotateBody(keypair, [initialKeyId])
      const replay = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            ...retryBody,
            stepUpOtp: otp,
            recoveryEcdhPublicKey: 'attacker-ecdh',
          }),
        }),
      )
      expect(replay.status).toBe(403)
      expect((await replay.json()).code).toBe('step_up_invalid')
    })

    it.each(['recoveryEcdhPublicKey', 'recoveryMlkemPublicKey', 'recoveryWrappedAK', 'recoveryAttestation'] as const)(
      'rejects a rotation with a blank %s (partial recovery slot)',
      async (field) => {
        const keypair = await setupRotatable([initialKeyId])
        const body = await rotateBody(keypair, [initialKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({ ...body, [field]: '' }),
          }),
        )
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('must be supplied together')
      },
    )

    it.each(['recoveryEcdhPublicKey', 'recoveryMlkemPublicKey', 'recoveryWrappedAK', 'recoveryAttestation'] as const)(
      'rejects a rotation omitting %s entirely',
      async (field) => {
        const keypair = await setupRotatable([initialKeyId])
        const { [field]: _omitted, ...body } = await rotateBody(keypair, [initialKeyId])
        const res = await app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(body),
          }),
        )
        expect(res.status).toBe(422)
      },
    )

    describe('passkey slot', () => {
      const appWith = (passkeyEnabled: boolean) =>
        new Elysia().use(
          createEncryptionRoutes(
            auth,
            db,
            createTestSettings({ passkeyEnabled, passkeyRpId: 'localhost' }),
            mockNotifications,
          ),
        ) as unknown as ReturnType<typeof createEncryptionRoutes>

      beforeEach(() => {
        app = appWith(true)
      })

      // Credential ids are unique across the shared test DB, so scope them per test.
      const passkeySlot = () => ({
        passkeyCredentialId: p('cred-1'),
        passkeyEcdhPublicKey: 'passkey-ecdh',
        passkeyMlkemPublicKey: 'passkey-mlkem',
        passkeyWrappedAK: 'passkey-wrapped-ak',
        passkeyAttestation: 'passkey-attestation',
      })

      const insertPasskeyRow = async (userId: string, credentialId: string) =>
        db.insert(passkeyTable).values({
          id: p(`pk-${credentialId}`),
          userId,
          publicKey: 'pk',
          credentialID: credentialId,
          counter: 0,
          deviceType: 'multiDevice',
          backedUp: true,
        })

      const rotate = async (body: Record<string, unknown>) =>
        app.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(body),
          }),
        )

      const readMetadata = async () =>
        db
          .select()
          .from(encryptionMetadataTable)
          .where(eq(encryptionMetadataTable.userId, p('u')))
          .then((rows) => rows[0])

      it('enrolls the slot on a rotation that carries it — no step-up', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))

        const res = await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })
        expect(res.status).toBe(200)

        const metadata = await readMetadata()
        expect(metadata.passkeyCredentialId).toBe(p('cred-1'))
        expect(metadata.passkeyEcdhPublicKey).toBe('passkey-ecdh')
        expect(metadata.passkeyMlkemPublicKey).toBe('passkey-mlkem')
        expect(metadata.passkeyWrappedAk).toBe('passkey-wrapped-ak')
        expect(metadata.passkeyAttestation).toBe('passkey-attestation')

        const canary = await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
        const served = await canary.json()
        expect(served.passkey_credential_id).toBe(p('cred-1'))
        expect(served.passkey_wrapped_ak).toBe('passkey-wrapped-ak')
        expect(served.passkey_attestation).toBe('passkey-attestation')
      })

      it('clears the slot on a rotation that omits it (removal)', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        expect((await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })).status).toBe(200)

        const res = await rotate(await rotateBody(keypair, [initialKeyId]))
        expect(res.status).toBe(200)

        const metadata = await readMetadata()
        expect(metadata.passkeyCredentialId).toBeNull()
        expect(metadata.passkeyEcdhPublicKey).toBeNull()
        expect(metadata.passkeyMlkemPublicKey).toBeNull()
        expect(metadata.passkeyWrappedAk).toBeNull()
        expect(metadata.passkeyAttestation).toBeNull()
      })

      it('rejects a partial slot — and nothing moves', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        const { passkeyAttestation: _omitted, ...partial } = passkeySlot()

        const res = await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...partial })
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('must be supplied together')
        expect((await readMetadata()).keyVersion).toBe(1)
      })

      // The delete hook's check and Better Auth's delete aren't atomic, so a
      // delete racing an enrollment relies on the foreign key to fail.
      it('refuses to delete a passkey row while its slot exists', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        expect((await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })).status).toBe(200)

        // The savepoint keeps the refused delete from aborting the test's transaction.
        await expect(
          db.transaction(async (tx) => {
            await tx.delete(passkeyTable).where(eq(passkeyTable.userId, p('u')))
          }),
        ).rejects.toThrow()
        expect((await readMetadata()).passkeyCredentialId).toBe(p('cred-1'))
      })

      it('drops the slot and stops serving it once passkeys are turned off', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        expect((await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })).status).toBe(200)

        app = appWith(false)
        const canary = await (
          await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
        ).json()
        expect(canary.passkey_wrapped_ak).toBeNull()

        const res = await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })
        expect(res.status).toBe(200)
        expect((await readMetadata()).passkeyCredentialId).toBeNull()
      })

      it('stores the passkey seal sent with a new slot', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))

        const res = await rotate({
          ...(await rotateBody(keypair, [initialKeyId])),
          ...passkeySlot(),
          passkeyContinuity: 'passkey-seal',
        })
        expect(res.status).toBe(200)

        expect((await readMetadata()).passkeyContinuity).toBe('passkey-seal')
        const canary = await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
        expect((await canary.json()).passkey_continuity).toBe('passkey-seal')
      })

      it('keeps the passkey seal on a rotation with the same slot keys and ignores a sent seal', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        const enroll = { ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot(), passkeyContinuity: 'seal' }
        expect((await rotate(enroll)).status).toBe(200)

        const res = await rotate({
          ...(await rotateBody(keypair, [initialKeyId])),
          ...passkeySlot(),
          passkeyWrappedAK: 'passkey-wrapped-new-ak',
          passkeyContinuity: 'replacement-seal',
        })
        expect(res.status).toBe(200)

        const metadata = await readMetadata()
        expect(metadata.passkeyWrappedAk).toBe('passkey-wrapped-new-ak')
        expect(metadata.passkeyContinuity).toBe('seal')
      })

      it('replaces the passkey seal when the slot keys change and clears it when none is sent', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        const enroll = { ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot(), passkeyContinuity: 'seal' }
        expect((await rotate(enroll)).status).toBe(200)

        const sealed = { ...passkeySlot(), passkeyEcdhPublicKey: 'sealed-ecdh', passkeyMlkemPublicKey: 'sealed-mlkem' }
        const replace = { ...(await rotateBody(keypair, [initialKeyId])), ...sealed, passkeyContinuity: 'new-seal' }
        expect((await rotate(replace)).status).toBe(200)
        expect((await readMetadata()).passkeyContinuity).toBe('new-seal')

        const unsealed = { ...passkeySlot(), passkeyEcdhPublicKey: 'other-ecdh' }
        expect((await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...unsealed })).status).toBe(200)
        expect((await readMetadata()).passkeyContinuity).toBeNull()
      })

      it('clears the passkey seal when the slot is removed', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        const enroll = { ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot(), passkeyContinuity: 'seal' }
        expect((await rotate(enroll)).status).toBe(200)

        expect((await rotate(await rotateBody(keypair, [initialKeyId]))).status).toBe(200)

        const metadata = await readMetadata()
        expect(metadata.passkeyCredentialId).toBeNull()
        expect(metadata.passkeyContinuity).toBeNull()
      })

      it('serves passkey_continuity as null while passkeys are off', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))
        const enroll = { ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot(), passkeyContinuity: 'seal' }
        expect((await rotate(enroll)).status).toBe(200)

        app = appWith(false)
        const canary = await (
          await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
        ).json()
        expect(canary).toHaveProperty('passkey_continuity', null)
      })

      it('rejects a passkey seal longer than 300 characters', async () => {
        const keypair = await setupRotatable([initialKeyId])
        await insertPasskeyRow(p('u'), p('cred-1'))

        const res = await rotate({
          ...(await rotateBody(keypair, [initialKeyId])),
          ...passkeySlot(),
          passkeyContinuity: 'x'.repeat(301),
        })
        expect(res.status).toBe(422)
        expect((await readMetadata()).passkeyCredentialId).toBeNull()
      })

      it("rejects a slot naming a passkey that isn't on the account", async () => {
        const keypair = await setupRotatable([initialKeyId])
        await createUserAndSession(p('other'), p('other-tok'))
        await insertPasskeyRow(p('other'), p('cred-1'))

        const res = await rotate({ ...(await rotateBody(keypair, [initialKeyId])), ...passkeySlot() })
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('does not name a passkey on this account')
      })
    })
  })

  // ─── v1→v2 upgrade ──────────────────────────────────────────────────

  describe('POST /encryption/upgrade', () => {
    const canarySecret = 'the-v1-content-key-canary-secret'

    const setupV1 = async () => {
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), 'unused', {
        schemeVersion: 1,
        signingKeyNull: true,
        canarySecretHash: await hashSecret(canarySecret),
      })
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
    }

    const upgradeBody = async (overrides: Record<string, unknown> = {}) => {
      const keypair = await generateSigningKeypair()
      return {
        nonce: await issueNonce(p('tok'), p('caller'), 'upgrade'),
        possessionProof: canarySecret,
        envelopes: [{ deviceId: p('caller'), wrappedCK: 'new-ak', attestation: 'att' }],
        wrappedKeys: [
          { keyId: initialKeyId, wrappedKey: 'fresh-dek-0' },
          { keyId: legacyKeyId, wrappedKey: 'absorbed-v1-ck' },
        ],
        primaryKeyId: initialKeyId,
        canaryIv: 'v2-iv',
        canaryCtext: 'v2-ctext',
        signingPublicKey: await exportSigningPublicKey(keypair),
        kdfSalt: 'v2-salt',
        ...recoverySlot,
        ...overrides,
      }
    }

    describe('a pending caller recovering with the v1 phrase', () => {
      /** The caller lost its trust; an old device still holds the v1 envelope. */
      const setupPendingCaller = async () => {
        await setupV1()
        await db
          .update(devicesTable)
          .set({ trusted: false, approvalPending: true })
          .where(eq(devicesTable.id, p('caller')))
        await db.delete(envelopesTable).where(eq(envelopesTable.deviceId, p('caller')))
        await insertDevice(p('old'), p('u'), { trusted: true })
        await insertEnvelope(p('old'), p('u'))
      }

      const recoveryEmail = () => `${p('u')}@test.com`
      const mintRecoveryCode = () => mintStepUpOtp(db, 'v1-phrase-recovery', recoveryEmail())
      /** Attempts already spent on the outstanding recovery code (`otp:attempts`). */
      const recoveryCodeAttempts = async () =>
        Number(
          (
            await db
              .select()
              .from(verification)
              .where(eq(verification.identifier, stepUpIdentifier('v1-phrase-recovery', recoveryEmail())))
          )[0]!.value.split(':')[1],
        )

      const postUpgrade = async (body: Record<string, unknown>) =>
        app.handle(
          new Request(`${baseUrl}/encryption/upgrade`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(body),
          }),
        )

      const schemeVersion = async () =>
        (
          await db
            .select()
            .from(encryptionMetadataTable)
            .where(eq(encryptionMetadataTable.userId, p('u')))
        )[0].schemeVersion

      const deviceRow = async (id: string) => (await db.select().from(devicesTable).where(eq(devicesTable.id, id)))[0]

      const nonceConsumed = async (nonce: string) =>
        (await db.select().from(challengeNoncesTable).where(eq(challengeNoncesTable.nonce, nonce)))[0].consumed

      it('refuses a valid possession proof and nonce without a step-up code, writing nothing', async () => {
        await useCommittedDatabase()
        await setupPendingCaller()
        const body = await upgradeBody()

        const response = await postUpgrade(body)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_required')
        expect(await schemeVersion()).toBe(1)
        expect(
          await db
            .select()
            .from(wrappedKeysTable)
            .where(eq(wrappedKeysTable.userId, p('u'))),
        ).toEqual([])
        expect(await nonceConsumed(body.nonce)).toBe(false)
        expect((await deviceRow(p('caller'))).trusted).toBe(false)
        expect((await deviceRow(p('old'))).trusted).toBe(true)
      })

      it('refuses a wrong step-up code and leaves the account untouched', async () => {
        await useCommittedDatabase()
        await setupPendingCaller()
        const otp = await mintRecoveryCode()
        const body = await upgradeBody({ stepUpOtp: otp === '00000000' ? '11111111' : '00000000' })

        const response = await postUpgrade(body)

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_invalid')
        expect(await schemeVersion()).toBe(1)
        expect(await nonceConsumed(body.nonce)).toBe(false)
        expect((await deviceRow(p('old'))).trusted).toBe(true)
        // The refusal commits the attempt charge, and the real code stays usable.
        expect(await recoveryCodeAttempts()).toBe(1)
        expect(await verifyStepUpOtp(db, 'v1-phrase-recovery', recoveryEmail(), otp)).toBe('valid')
      })

      it('upgrades with the proof and a valid code, trusting the caller and dropping the old devices', async () => {
        await setupPendingCaller()
        // Already waiting for approval before the upgrade.
        await insertDevice(p('waiting'), p('u'))
        const otp = await mintRecoveryCode()

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: otp }))

        expect(response.status).toBe(200)
        expect(await schemeVersion()).toBe(2)
        expect(await deviceRow(p('caller'))).toMatchObject({ trusted: true, approvalPending: false })
        // Neither stays pending, so the recovered device is not asked to approve them.
        expect(await deviceRow(p('old'))).toMatchObject({ trusted: false, approvalPending: false })
        expect(await deviceRow(p('waiting'))).toMatchObject({ trusted: false, approvalPending: false })
        expect(
          await db
            .select()
            .from(envelopesTable)
            .where(eq(envelopesTable.deviceId, p('old'))),
        ).toEqual([])
        // Consumed on commit, so the same code cannot authorize anything again.
        expect(await verifyStepUpOtp(db, 'v1-phrase-recovery', recoveryEmail(), otp)).not.toBe('valid')
        await flushNotifications()
        expect(sentEmails.map((email) => email.kind)).toEqual(['encryption-set-up', 'recovery-phrase-used'])
      })

      it('refuses a wrong possession proof before the step-up code is checked or charged', async () => {
        await useCommittedDatabase()
        await setupPendingCaller()
        const otp = await mintRecoveryCode()
        const wrongCode = otp === '00000000' ? '11111111' : '00000000'

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: wrongCode, possessionProof: 'leaked-guess' }))

        expect(response.status).toBe(403)
        expect((await response.json()).error).toBe('Invalid CK-possession proof')
        expect(await schemeVersion()).toBe(1)
        expect((await deviceRow(p('caller'))).trusted).toBe(false)
        expect((await deviceRow(p('old'))).trusted).toBe(true)
        // Without the canary secret, a session cannot spend the owner's attempts.
        expect(await recoveryCodeAttempts()).toBe(0)
      })

      it('does not accept a code minted for a recovery phrase change', async () => {
        await setupPendingCaller()
        const phraseChangeCode = await mintStepUpCode(p('u'))

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: phraseChangeCode }))

        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('step_up_invalid')
        expect(await schemeVersion()).toBe(1)
      })

      /** Trusted bridges, which keep their trust through a migration and count toward the cap. */
      const insertTrustedBridges = async (count: number) => {
        const bridgeIds = Array.from({ length: count }, (_, index) => p(`bridge-${index}`))
        for (const id of bridgeIds) {
          await insertDevice(id, p('u'), { trusted: true, keyless: true })
        }
        await db.update(devicesTable).set({ deviceType: 'bridge' }).where(inArray(devicesTable.id, bridgeIds))
      }

      it('recovers even when the trusted bridges alone fill the device cap', async () => {
        await setupPendingCaller()
        await insertTrustedBridges(maxActiveDevicesPerUser)

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: await mintRecoveryCode() }))

        expect(response.status).toBe(200)
        expect((await deviceRow(p('caller'))).trusted).toBe(true)
      })

      it('rolls back trust, sibling demotion and the code when a late write fails', async () => {
        await useCommittedDatabase()
        await setupPendingCaller()
        const otp = await mintRecoveryCode()
        // Org escrow without an orgEnvelope throws after the caller is trusted.
        const escrow = new Elysia().use(
          createEncryptionRoutes(auth, db, createTestSettings({ orgEscrowEnabled: true }), mockNotifications),
        )

        const response = await escrow.handle(
          new Request(`${baseUrl}/encryption/upgrade`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(await upgradeBody({ stepUpOtp: otp })),
          }),
        )

        expect(response.status).toBe(400)
        expect(await schemeVersion()).toBe(1)
        expect(await deviceRow(p('caller'))).toMatchObject({ trusted: false, approvalPending: true })
        expect((await deviceRow(p('old'))).trusted).toBe(true)
        expect(await verifyStepUpOtp(db, 'v1-phrase-recovery', recoveryEmail(), otp)).toBe('valid')
      })

      it('refuses an untrusted caller that is not pending, even with a valid code', async () => {
        await setupPendingCaller()
        await db
          .update(devicesTable)
          .set({ approvalPending: false })
          .where(eq(devicesTable.id, p('caller')))
        const otp = await mintRecoveryCode()

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: otp }))

        expect(response.status).toBe(403)
        expect((await response.json()).error).toBe(
          'Only trusted devices, or a pending device recovering a v1 account, can upgrade encryption',
        )
        expect(await schemeVersion()).toBe(1)
      })

      it.each(['bridge', 'cli'] as const)('refuses a pending %s caller', async (deviceType) => {
        await setupPendingCaller()
        await db
          .update(devicesTable)
          .set({ deviceType })
          .where(eq(devicesTable.id, p('caller')))
        const otp = await mintRecoveryCode()

        const response = await postUpgrade(await upgradeBody({ stepUpOtp: otp }))

        expect(response.status).toBe(403)
        expect((await response.json()).error).toBe(
          'Only trusted devices, or a pending device recovering a v1 account, can upgrade encryption',
        )
        expect(await schemeVersion()).toBe(1)
        expect(await verifyStepUpOtp(db, 'v1-phrase-recovery', recoveryEmail(), otp)).toBe('valid')
      })
    })

    it('flips scheme 1→2, persists keyring "0"+"v1", and registers the signing key', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()),
        }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scheme_version).toBe(2)
      expect(body.key_version).toBe(2)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.schemeVersion).toBe(2)
      expect(metadata.signingPublicKey).not.toBeNull()
      expect(metadata.recoveryEcdhPublicKey).toBe(recoverySlot.recoveryEcdhPublicKey)
      expect(metadata.recoveryMlkemPublicKey).toBe(recoverySlot.recoveryMlkemPublicKey)
      expect(metadata.recoveryWrappedAk).toBe(recoverySlot.recoveryWrappedAK)
      const keys = await db
        .select()
        .from(wrappedKeysTable)
        .where(eq(wrappedKeysTable.userId, p('u')))
      expect(keys.map((k) => k.keyId).sort()).toEqual([initialKeyId, legacyKeyId].sort())
    })

    it("stores the new phrase's continuity seal", async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody({ recoveryContinuity: 'upgrade-seal' })),
        }),
      )
      expect(res.status).toBe(200)

      const [metadata] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect(metadata.recoveryContinuity).toBe('upgrade-seal')
    })

    it('rejects a wrong possession proof (D1)', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody({ possessionProof: 'not-the-canary-secret' })),
        }),
      )
      expect(res.status).toBe(403)
      expect((await res.json()).error).toBe('Invalid CK-possession proof')
    })

    it('rejects a keyring missing the fresh primary "0"', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(
            await upgradeBody({
              wrappedKeys: [
                { keyId: legacyKeyId, wrappedKey: 'absorbed' },
                { keyId: 'ws1', wrappedKey: 'w' },
              ],
            }),
          ),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain(initialKeyId)
    })

    it('rejects an EXTRA key_id alongside "0" and "v1" (mint paths are exact-set)', async () => {
      // A hostile migrator could otherwise mint an arbitrary id at the moment the
      // account is born — including one crafted to collide with the next
      // allocation and wedge the account's first DEK rotation (THU-871).
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(
            await upgradeBody({
              wrappedKeys: [
                { keyId: initialKeyId, wrappedKey: 'fresh' },
                { keyId: legacyKeyId, wrappedKey: 'absorbed' },
                { keyId: '10000000000000000', wrappedKey: 'planted' },
              ],
            }),
          ),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('10000000000000000')
    })

    it('rejects a keyring missing the "v1" slot', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(
            await upgradeBody({
              wrappedKeys: [
                { keyId: initialKeyId, wrappedKey: 'fresh' },
                { keyId: 'ws1', wrappedKey: 'w' },
              ],
            }),
          ),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain(legacyKeyId)
    })

    it('migrates only the caller, clears active regular sibling envelopes and preserves already-pending row state', async () => {
      await setupV1()
      for (const id of ['other', 'keyless', 'cli', 'bridge', 'pending', 'revoked']) {
        await insertDevice(p(id), p('u'), {
          trusted: id !== 'pending' && id !== 'revoked',
          keyless: id === 'keyless' || id === 'bridge',
          revokedAt: id === 'revoked' ? now : undefined,
        })
        await db
          .update(devicesTable)
          .set({
            deviceType: id === 'cli' ? 'cli' : id === 'bridge' ? 'bridge' : 'normal',
            nodeId: `${id}-node`,
            nodeIdAttestedAt: now,
          })
          .where(eq(devicesTable.id, p(id)))
        await insertEnvelope(p(id), p('u'))
      }
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()), // envelopes only cover caller
        }),
      )
      expect(res.status).toBe(200)
      const [caller] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('caller')))
      expect(caller.trusted).toBe(true)
      expect(caller.approvalPending).toBe(false)
      for (const id of ['other', 'keyless']) {
        const [device] = await db
          .select()
          .from(devicesTable)
          .where(eq(devicesTable.id, p(id)))
        expect(device.trusted).toBe(false)
        expect(device.approvalPending).toBe(true)
        expect(device.nodeId).toBeNull()
        expect(device.nodeIdAttestedAt).toBeNull()
        expect(
          await db
            .select()
            .from(envelopesTable)
            .where(eq(envelopesTable.deviceId, p(id))),
        ).toEqual([])
      }
      for (const id of ['cli', 'bridge', 'pending', 'revoked']) {
        const [device] = await db
          .select()
          .from(devicesTable)
          .where(eq(devicesTable.id, p(id)))
        expect(device.trusted).toBe(id === 'cli' || id === 'bridge')
        expect(device.nodeId).toBe(`${id}-node`)
        expect(
          await db
            .select()
            .from(envelopesTable)
            .where(eq(envelopesTable.deviceId, p(id))),
        ).toHaveLength(id === 'pending' ? 0 : 1)
      }
    })

    it('clears normal pending or denied sibling envelopes without changing those rows', async () => {
      await useCommittedDatabase()
      await setupV1()
      for (const id of ['trusted', 'pending', 'denied', 'revoked']) {
        await insertDevice(p(id), p('u'), {
          trusted: id === 'trusted',
          approvalPending: id === 'pending',
          revokedAt: id === 'revoked' ? now : undefined,
        })
        await db
          .update(devicesTable)
          .set({ nodeId: 'sibling-node' })
          .where(eq(devicesTable.id, p(id)))
        await insertEnvelope(p(id), p('u'), 'old-v1-envelope')
      }
      const before = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.userId, p('u')))
      const response = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()),
        }),
      )
      expect(response.status).toBe(200)
      for (const id of ['trusted', 'pending', 'denied', 'revoked']) {
        const [device] = await db
          .select()
          .from(devicesTable)
          .where(eq(devicesTable.id, p(id)))
        if (id === 'trusted') {
          expect(device.trusted).toBe(false)
          expect(device.approvalPending).toBe(true)
          expect(device.nodeId).toBeNull()
        } else {
          expect(device).toEqual(before.find((row) => row.id === p(id))!)
        }
        const envelopes = await db
          .select()
          .from(envelopesTable)
          .where(eq(envelopesTable.deviceId, p(id)))
        expect(envelopes).toHaveLength(id === 'revoked' ? 1 : 0)
      }
    })

    it('rolls back removal of normal pending envelopes when a later migration write fails', async () => {
      await useCommittedDatabase()
      await setupV1()
      await insertDevice(p('pending'), p('u'))
      await db
        .update(devicesTable)
        .set({ nodeId: 'old-node' })
        .where(eq(devicesTable.id, p('pending')))
      await insertEnvelope(p('pending'), p('u'), 'pending-v1-envelope')
      const [before] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('pending')))
      const escrow = new Elysia().use(
        createEncryptionRoutes(auth, db, createTestSettings({ orgEscrowEnabled: true }), mockNotifications),
      )
      const response = await escrow.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()),
        }),
      )
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('orgEnvelope is required when org escrow is enabled')
      expect(
        (
          await db
            .select()
            .from(devicesTable)
            .where(eq(devicesTable.id, p('pending')))
        )[0],
      ).toEqual(before)
      expect(
        (
          await db
            .select()
            .from(envelopesTable)
            .where(eq(envelopesTable.deviceId, p('pending')))
        )[0].wrappedCk,
      ).toBe('pending-v1-envelope')
    })

    it('rejects a sibling envelope even when the server lists that sibling as trusted', async () => {
      await setupV1()
      await insertDevice(p('other'), p('u'), { trusted: true })
      const body = await upgradeBody()
      body.envelopes.push({ deviceId: p('other'), wrappedCK: 'sibling-ak', attestation: 'att' })
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(body),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('Unexpected envelope recipients')
    })

    it('rolls back sibling demotion, bindings, envelopes and nonce when a late migration write fails', async () => {
      await useCommittedDatabase()
      await setupV1()
      await insertDevice(p('other'), p('u'), { trusted: true })
      await db
        .update(devicesTable)
        .set({ nodeId: 'old-node', nodeIdAttestedAt: now })
        .where(eq(devicesTable.id, p('other')))
      await insertEnvelope(p('other'), p('u'), 'old-envelope')
      const body = await upgradeBody()
      const escrow = new Elysia().use(
        createEncryptionRoutes(auth, db, createTestSettings({ orgEscrowEnabled: true }), mockNotifications),
      )
      const res = await escrow.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(body),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('orgEnvelope is required when org escrow is enabled')
      const [sibling] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('other')))
      expect(sibling.trusted).toBe(true)
      expect(sibling.nodeId).toBe('old-node')
      expect(sibling.nodeIdAttestedAt).toEqual(now)
      expect(
        (
          await db
            .select()
            .from(envelopesTable)
            .where(eq(envelopesTable.deviceId, p('other')))
        )[0].wrappedCk,
      ).toBe('old-envelope')
      expect(
        (
          await db
            .select()
            .from(encryptionMetadataTable)
            .where(eq(encryptionMetadataTable.userId, p('u')))
        )[0].schemeVersion,
      ).toBe(1)
      expect(
        await db
          .select()
          .from(wrappedKeysTable)
          .where(eq(wrappedKeysTable.userId, p('u'))),
      ).toEqual([])
      expect(
        (await db.select().from(challengeNoncesTable).where(eq(challengeNoncesTable.nonce, body.nonce)))[0].consumed,
      ).toBe(false)
    })

    it('answers a demoted concurrent loser with 409 before trust, nonce or key insert checks', async () => {
      await useCommittedDatabase()
      await setupV1()
      await insertDevice(p('loser'), p('u'), { trusted: true })
      const body = await upgradeBody()
      expect(
        (
          await app.handle(
            new Request(`${baseUrl}/encryption/upgrade`, {
              method: 'POST',
              headers: authHeaders(p('tok'), p('caller')),
              body: JSON.stringify(body),
            }),
          )
        ).status,
      ).toBe(200)
      await bindSession(p('u'), p('loser'))
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('loser')),
          body: JSON.stringify({
            ...body,
            envelopes: [{ deviceId: p('loser'), wrappedCK: 'losing-ak', attestation: 'att' }],
          }),
        }),
      )
      expect(res.status).toBe(409)
      expect(
        await db
          .select()
          .from(wrappedKeysTable)
          .where(eq(wrappedKeysTable.userId, p('u'))),
      ).toHaveLength(2)
    })

    it('a second concurrent migrator loses the CAS (409)', async () => {
      await setupV1()
      const first = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()),
        }),
      )
      expect(first.status).toBe(200)

      // Second upgrade with a fresh nonce but the account is already scheme 2.
      const second = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody()),
        }),
      )
      expect(second.status).toBe(409)
    })

    it('rejects a replayed / unknown upgrade nonce', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody({ nonce: 'never-issued-nonce' })),
        }),
      )
      expect(res.status).toBe(403)
      expect((await res.json()).error).toBe('Invalid or expired upgrade nonce')
    })

    it('rejects an upgrade with a partial recovery slot', async () => {
      await setupV1()
      const res = await app.handle(
        new Request(`${baseUrl}/encryption/upgrade`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify(await upgradeBody({ recoveryWrappedAK: '' })),
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('must be supplied together')
    })
  })

  // ─── deny (challenge proof) ─────────────────────────────────────────

  describe('POST /devices/:deviceId/deny', () => {
    it('denies a pending device with a valid proof', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'deny', keypair)
      const res = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/deny`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ proof }),
        }),
      )
      expect(res.status).toBe(204)
      const [target] = await db
        .select()
        .from(devicesTable)
        .where(eq(devicesTable.id, p('target')))
      expect(target.approvalPending).toBe(false)
    })

    it('rejects deny with a forged proof', async () => {
      const keypair = await generateSigningKeypair()
      const attacker = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'deny', attacker)
      const res = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/deny`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ proof }),
        }),
      )
      expect(res.status).toBe(403)
    })
  })

  // ─── CLI devices ────────────────────────────────────────────────────

  describe('CLI devices', () => {
    const cliId = 'cli-019f0000-0000-7000-8000-000000000401'

    /** An extra session bound to a device, for a caller that is not the user's primary test session. */
    const addSession = async (userId: string, token: string, deviceId: string) => {
      await db.insert(sessionTable).values({
        id: `session-${token}`,
        expiresAt,
        token,
        createdAt: now,
        updatedAt: now,
        userId,
        deviceId,
      })
    }

    const readDevice = async (deviceId: string) => {
      const [row] = await db.select().from(devicesTable).where(eq(devicesTable.id, deviceId))
      return row
    }

    const envelopeRows = (deviceId: string) =>
      db.select().from(envelopesTable).where(eq(envelopesTable.deviceId, deviceId))

    /** An app approver `caller` (trusted, with an envelope) and a signing keypair on a v2 account. */
    const setupApprover = async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      return keypair
    }

    const approve = async (keypair: CryptoKeyPair, targetId: string) =>
      app.handle(
        new Request(`${baseUrl}/devices/${targetId}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            wrappedCK: 'cli-ak',
            attestation: await deviceAttestationFor(keypair, targetId),
            proof: await proofFor(p('tok'), p('caller'), 'approve', keypair),
          }),
        }),
      )

    const denyAs = async (keypair: CryptoKeyPair, targetId: string) =>
      app.handle(
        new Request(`${baseUrl}/devices/${targetId}/deny`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({ proof: await proofFor(p('tok'), p('caller'), 'deny', keypair) }),
        }),
      )

    const getOwnEnvelope = (token: string, deviceId: string) =>
      app.handle(new Request(`${baseUrl}/devices/me/envelope`, { headers: authHeaders(token, deviceId) }))

    it('is approved by an app device, which trusts the CLI and emails the account', async () => {
      const keypair = await setupApprover()
      await insertDevice(cliId, p('u'), { deviceType: 'cli' })

      const response = await approve(keypair, cliId)

      expect(response.status).toBe(200)
      expect(await readDevice(cliId)).toMatchObject({ trusted: true, approvalPending: false, deviceType: 'cli' })
      expect(await envelopeRows(cliId)).toHaveLength(1)
      await flushNotifications()
      expect(sentEmails.map((e) => e.kind)).toEqual(['device-approved'])
    })

    it('cannot bootstrap or re-key its own envelope', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), cliId)
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(cliId, p('u'), { deviceType: 'cli' })

      const response = await app.handle(
        new Request(`${baseUrl}/devices/${cliId}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
          body: JSON.stringify({
            wrappedCK: 'self-ak',
            attestation: 'att',
            proof: await proofFor(p('tok'), cliId, 'approve', keypair),
          }),
        }),
      )

      expect(response.status).toBe(404)
      expect(await envelopeRows(cliId)).toHaveLength(0)
      expect((await readDevice(cliId)).trusted).toBe(false)
    })

    it('cannot approve or deny another device, even when approved', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), cliId)
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(cliId, p('u'), { trusted: true, deviceType: 'cli' })
      await insertEnvelope(cliId, p('u'))
      await insertDevice(p('target'), p('u'))

      const approveResponse = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
          body: JSON.stringify({
            wrappedCK: 'ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof: await proofFor(p('tok'), cliId, 'approve', keypair),
          }),
        }),
      )
      const denyResponse = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/deny`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
          body: JSON.stringify({ proof: await proofFor(p('tok'), cliId, 'deny', keypair) }),
        }),
      )

      expect(approveResponse.status).toBe(403)
      expect(denyResponse.status).toBe(403)
      expect(await readDevice(p('target'))).toMatchObject({ trusted: false, approvalPending: true })
    })

    it('is reset to account-only, envelope dropped, when an app device denies it', async () => {
      const keypair = await setupApprover()
      await insertDevice(cliId, p('u'), { deviceType: 'cli' })
      await insertEnvelope(cliId, p('u'))
      await addSession(p('u'), p('cli-tok'), cliId)

      const response = await denyAs(keypair, cliId)

      expect(response.status).toBe(204)
      expect(await readDevice(cliId)).toMatchObject({
        deviceType: 'cli',
        trusted: true,
        approvalPending: false,
        publicKey: null,
        mlkemPublicKey: null,
        revokedAt: null,
      })
      expect(await envelopeRows(cliId)).toHaveLength(0)
      expect((await getOwnEnvelope(p('cli-tok'), cliId)).status).toBe(422)
    })

    it('is reset to account-only, envelope dropped, when it cancels its own pending request', async () => {
      await createUserAndSession(p('u'), p('tok'), cliId)
      await insertDevice(cliId, p('u'), { deviceType: 'cli' })
      await insertEnvelope(cliId, p('u'))

      const response = await app.handle(
        new Request(`${baseUrl}/devices/me/cancel-pending`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
          body: '{}',
        }),
      )

      expect(response.status).toBe(204)
      expect(await readDevice(cliId)).toMatchObject({
        trusted: true,
        approvalPending: false,
        publicKey: null,
        mlkemPublicKey: null,
      })
      expect(await envelopeRows(cliId)).toHaveLength(0)
      expect((await getOwnEnvelope(p('tok'), cliId)).status).toBe(422)
    })

    it('keeps an approved CLI and its envelope when a late deny or cancel reaches the reset', async () => {
      await createUserAndSession(p('u'), p('tok'), cliId)
      await insertDevice(cliId, p('u'), { trusted: true, deviceType: 'cli' })
      await insertEnvelope(cliId, p('u'))

      const reset = await resetCliAndDropEnvelope(db, cliId, p('u'))

      expect(reset).toHaveLength(0)
      expect(await readDevice(cliId)).toMatchObject({ trusted: true, publicKey: expect.any(String) })
      expect(await envelopeRows(cliId)).toHaveLength(1)
    })

    it('is an envelope-targets recipient once approved, and an account-only CLI is not', async () => {
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertDevice(cliId, p('u'), { trusted: true, deviceType: 'cli' })
      const accountOnlyId = 'cli-019f0000-0000-7000-8000-000000000402'
      await insertDevice(accountOnlyId, p('u'), { trusted: true, deviceType: 'cli', keyless: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/envelope-targets`, { headers: authHeaders(p('tok'), p('caller')) }),
      )

      const { devices } = (await res.json()) as { devices: Array<{ device_id: string }> }
      expect(devices.map((device) => device.device_id).sort()).toEqual([p('caller'), cliId].sort())
    })

    it('is refused by /encryption/rotate and /encryption/step-up/request even when approved', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), cliId)
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(cliId, p('u'), { trusted: true, deviceType: 'cli' })
      await insertEnvelope(cliId, p('u'))

      const rotate = await app.handle(
        new Request(`${baseUrl}/encryption/rotate`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
          body: JSON.stringify({
            proof: await proofFor(p('tok'), cliId, 'rotate', keypair),
            envelopes: [{ deviceId: cliId, wrappedCK: 'new-ak', attestation: 'att' }],
            wrappedKeys: [{ keyId: initialKeyId, wrappedKey: 'rewrapped' }],
            canaryIv: 'iv',
            canaryCtext: 'ctext',
            signingPublicKey: await exportSigningPublicKey(keypair),
            kdfSalt: 'salt',
            ...recoverySlot,
          }),
        }),
      )
      const stepUp = await app.handle(
        new Request(`${baseUrl}/encryption/step-up/request`, {
          method: 'POST',
          headers: authHeaders(p('tok'), cliId),
        }),
      )

      expect(rotate.status).toBe(403)
      expect(stepUp.status).toBe(403)
      expect(sentEmails).toEqual([])
    })

    describe('end to end, from account-only to a PowerSync token', () => {
      let chainApp: Pick<ReturnType<typeof createEncryptionRoutes>, 'handle'>

      beforeEach(() => {
        const settings = createTestSettings({
          betterAuthSecret,
          cliDeviceRegistrationEnabled: true,
          powersyncJwtSecret: 'test-jwt-secret-min-32-chars-long',
          powersyncJwtKid: 'test-kid',
          powersyncUrl: 'https://powersync.example.com',
        })
        chainApp = new Elysia()
          .use(createEncryptionRoutes(auth, db, settings, mockNotifications))
          .use(createDeviceApprovalSessionRoutes(auth, db))
          .use(createAccountRoutes(auth, settings, db, { notifications: mockNotifications }))
          .use(createPowerSyncRoutes(auth, settings, db))
        app = chainApp
      })

      const call = (token: string, deviceId: string, method: string, path: string, body?: unknown) =>
        chainApp.handle(
          new Request(`${baseUrl}${path}`, {
            method,
            headers: authHeaders(token, deviceId),
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )

      it('registers, shows the code, is approved by an app device, and then syncs', async () => {
        const keypair = await setupApprover()
        // The CLI's own device-grant session starts unbound; PUT /devices/cli binds it.
        await db.insert(sessionTable).values({
          id: 'session-cli-chain',
          expiresAt,
          token: p('cli-tok'),
          createdAt: now,
          updatedAt: now,
          userId: p('u'),
        })

        const registered = await registerCliDevice(chainApp, signToken(p('cli-tok')), cliId, { apiPrefix: '' })
        expect(registered.status).toBe(200)
        expect((await call(p('cli-tok'), cliId, 'GET', '/powersync/token')).status).toBe(403)

        const enrolled = await call(p('cli-tok'), cliId, 'POST', '/devices', {
          deviceId: cliId,
          publicKey: 'cli-public-key',
          mlkemPublicKey: 'cli-mlkem-public-key',
          name: 'Thunderbolt CLI',
        })
        expect(enrolled.status).toBe(200)
        expect((await enrolled.json()).trusted).toBe(false)
        expect((await call(p('cli-tok'), cliId, 'GET', '/powersync/token')).status).toBe(403)

        const sessionId = '0123456789abcdef0123456789abcdef'
        const commit = await call(p('cli-tok'), cliId, 'POST', '/devices/me/approval-session', {
          sessionId,
          commitment: 'c'.repeat(64),
        })
        expect(commit.status).toBe(204)
        const challenged = await call(p('tok'), p('caller'), 'POST', `/devices/${cliId}/approval-session/challenge`, {
          sessionId,
          challenge: 'a'.repeat(64),
        })
        expect(challenged.status).toBe(204)
        const revealed = await call(p('cli-tok'), cliId, 'POST', '/devices/me/approval-session/reveal', {
          sessionId,
          reveal: 'b'.repeat(64),
        })
        expect(revealed.status).toBe(204)

        expect((await approve(keypair, cliId)).status).toBe(200)

        const envelope = await getOwnEnvelope(p('cli-tok'), cliId)
        expect(envelope.status).toBe(200)
        expect(await envelope.json()).toMatchObject({ trusted: true, wrappedCK: 'cli-ak' })
        const token = await call(p('cli-tok'), cliId, 'GET', '/powersync/token')
        expect(token.status).toBe(200)
        expect(typeof (await token.json()).token).toBe('string')
      })

      /** An approved CLI with a real P-256 key, bound to its own session. */
      const seedApprovedCli = async (keys: Awaited<ReturnType<typeof createDeviceKeys>>) => {
        await setupApprover()
        await insertDevice(cliId, p('u'), { trusted: true, deviceType: 'cli', publicKey: keys.publicKeyBase64 })
        await insertEnvelope(cliId, p('u'), 'cli-ak')
        await addSession(p('u'), p('victim-tok'), cliId)
      }

      const grantSession = (token: string) =>
        db.insert(sessionTable).values({
          id: `session-${token}`,
          expiresAt,
          token,
          createdAt: now,
          updatedAt: now,
          userId: p('u'),
          deviceId: 'cli-registration-pending',
        })

      it('a second grant session cannot take over an approved CLI id without its key', async () => {
        const keys = await createDeviceKeys()
        await seedApprovedCli(keys)
        await grantSession(p('attack-tok'))

        const takeover = await registerCliDevice(chainApp, signToken(p('attack-tok')), cliId, { apiPrefix: '' })

        expect(takeover.status).toBe(409)
        expect(await takeover.json()).toEqual({ code: 'DEVICE_KEY_PROOF_REQUIRED' })
        expect(await envelopeRows(cliId)).toHaveLength(1)
        expect((await call(p('victim-tok'), cliId, 'GET', '/powersync/token')).status).toBe(200)
        expect((await getOwnEnvelope(p('victim-tok'), cliId)).status).toBe(200)
      })

      it('drops a session that bound while the CLI row was account-only once the real CLI enrols', async () => {
        const keypair = await setupApprover()
        await grantSession(p('victim-tok'))
        expect((await registerCliDevice(chainApp, signToken(p('victim-tok')), cliId, { apiPrefix: '' })).status).toBe(
          200,
        )
        await grantSession(p('attack-tok'))
        expect((await registerCliDevice(chainApp, signToken(p('attack-tok')), cliId, { apiPrefix: '' })).status).toBe(
          200,
        )

        const enrolled = await call(p('victim-tok'), cliId, 'POST', '/devices', {
          deviceId: cliId,
          publicKey: 'victim-public-key',
          mlkemPublicKey: 'victim-mlkem-public-key',
          name: 'Thunderbolt CLI',
        })
        expect(enrolled.status).toBe(200)
        expect((await approve(keypair, cliId)).status).toBe(200)

        expect((await call(p('attack-tok'), cliId, 'GET', '/powersync/token')).status).toBe(401)
        expect((await call(p('attack-tok'), cliId, 'POST', '/devices/me/cancel-pending', {})).status).toBe(401)
        expect((await call(p('victim-tok'), cliId, 'GET', '/powersync/token')).status).toBe(200)
      })

      it('rebinds a new CLI session once it opens the sealed bind nonce', async () => {
        const keys = await createDeviceKeys()
        await seedApprovedCli(keys)
        await grantSession(p('new-tok'))

        const challenge = await call(p('new-tok'), cliId, 'GET', '/devices/me/bind-challenge')
        expect(challenge.status).toBe(200)
        const nonce = await openSealed(keys.privateKey, (await challenge.json()).sealed)
        const rebound = await registerCliDevice(chainApp, signToken(p('new-tok')), cliId, {
          apiPrefix: '',
          bindNonce: nonce,
        })

        expect(rebound.status).toBe(200)
        expect(await readDevice(cliId)).toMatchObject({ trusted: true, publicKey: keys.publicKeyBase64 })
        expect((await call(p('new-tok'), cliId, 'GET', '/powersync/token')).status).toBe(200)
      })
    })
  })

  // ─── Org escrow (THU-804) ───────────────────────────────────────────

  describe('org escrow', () => {
    let escrowApp: ReturnType<typeof createEncryptionRoutes>

    // THU-866: enabling escrow is the server's entire configuration surface — it
    // holds no escrow public key, so there is nothing here to generate or match.
    beforeEach(() => {
      const escrowSettings = createTestSettings({ orgEscrowEnabled: true })
      escrowApp = new Elysia().use(createEncryptionRoutes(createAuth(db), db, escrowSettings)) as unknown as ReturnType<
        typeof createEncryptionRoutes
      >
    })

    const orgEnvelopeRow = async (userId: string) =>
      db
        .select()
        .from(orgEnvelopesTable)
        .where(eq(orgEnvelopesTable.userId, userId))
        .then((rows) => rows[0] ?? null)

    const bootstrapBody = async (extra: Record<string, unknown> = {}) => {
      const keypair = await generateSigningKeypair()
      return {
        wrappedCK: 'wrapped-ak-boot',
        attestation: 'att',
        canaryIv: 'boot-iv',
        canaryCtext: 'boot-ctext',
        signingPublicKey: await exportSigningPublicKey(keypair),
        kdfSalt: 'boot-salt',
        wrappedKeys: [{ keyId: initialKeyId, wrappedKey: 'wrapped-dek-0' }],
        ...recoverySlot,
        ...extra,
      }
    }

    const bootstrap = async (
      target: Pick<ReturnType<typeof createEncryptionRoutes>, 'handle'>,
      body: Awaited<ReturnType<typeof bootstrapBody>>,
    ) =>
      target.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify(body),
        }),
      )

    describe('first-device bootstrap', () => {
      it('rejects a bootstrap missing orgEnvelope when escrow is enabled (400)', async () => {
        await createUserAndSession(p('u'), p('tok'), p('d'))
        await insertDevice(p('d'), p('u'))

        const res = await bootstrap(escrowApp, await bootstrapBody())

        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('orgEnvelope')
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })

      it('persists the org envelope verbatim when provided', async () => {
        await createUserAndSession(p('u'), p('tok'), p('d'))
        await insertDevice(p('d'), p('u'))

        const res = await bootstrap(escrowApp, await bootstrapBody({ orgEnvelope: 'org-wrapped-ak' }))

        expect(res.status).toBe(200)
        const row = await orgEnvelopeRow(p('u'))
        expect(row?.wrappedAk).toBe('org-wrapped-ak')
      })

      it('ignores a provided orgEnvelope entirely when escrow is disabled', async () => {
        await createUserAndSession(p('u'), p('tok'), p('d'))
        await insertDevice(p('d'), p('u'))

        const res = await bootstrap(app, await bootstrapBody({ orgEnvelope: 'org-wrapped-ak' }))

        expect(res.status).toBe(200)
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })
    })

    describe('device approval', () => {
      it('does NOT require an orgEnvelope (approval does not change the AK)', async () => {
        const keypair = await generateSigningKeypair()
        await createUserAndSession(p('u'), p('tok'), p('caller'))
        await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
        await insertDevice(p('caller'), p('u'), { trusted: true })
        await insertEnvelope(p('caller'), p('u'))
        await insertDevice(p('target'), p('u'))

        const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
        const res = await escrowApp.handle(
          new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify({
              wrappedCK: 'target-ak',
              attestation: await deviceAttestationFor(keypair, p('target')),
              proof,
            }),
          }),
        )

        expect(res.status).toBe(200)
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })
    })

    describe('POST /encryption/rotate', () => {
      const setupRotatable = async () => {
        const keypair = await generateSigningKeypair()
        await createUserAndSession(p('u'), p('tok'), p('caller'))
        await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
        await insertDevice(p('caller'), p('u'), { trusted: true })
        await insertEnvelope(p('caller'), p('u'))
        await insertWrappedKeyRow(p('u'), initialKeyId)
        return keypair
      }

      const rotateBody = async (keypair: CryptoKeyPair, extra: Record<string, unknown> = {}) => ({
        proof: await proofFor(p('tok'), p('caller'), 'rotate', keypair),
        envelopes: [{ deviceId: p('caller'), wrappedCK: 'new-ak', attestation: 'att' }],
        wrappedKeys: [{ keyId: initialKeyId, wrappedKey: `rewrapped-${initialKeyId}` }],
        canaryIv: 'new-iv',
        canaryCtext: 'new-ctext',
        signingPublicKey: await exportSigningPublicKey(keypair),
        kdfSalt: 'new-salt',
        ...recoverySlot,
        ...extra,
      })

      const rotate = async (
        target: Pick<ReturnType<typeof createEncryptionRoutes>, 'handle'>,
        body: Awaited<ReturnType<typeof rotateBody>>,
      ) =>
        target.handle(
          new Request(`${baseUrl}/encryption/rotate`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(body),
          }),
        )

      it('rejects a rotation missing orgEnvelope when escrow is enabled (400)', async () => {
        const keypair = await setupRotatable()
        const res = await rotate(escrowApp, await rotateBody(keypair))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('orgEnvelope')
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })

      it('persists the org envelope wrapping the NEW AK when provided', async () => {
        const keypair = await setupRotatable()
        const res = await rotate(escrowApp, await rotateBody(keypair, { orgEnvelope: 'org-wrapped-new-ak' }))
        expect(res.status).toBe(200)
        const row = await orgEnvelopeRow(p('u'))
        expect(row?.wrappedAk).toBe('org-wrapped-new-ak')
      })

      it('never persists an orgEnvelope when escrow is disabled', async () => {
        const keypair = await setupRotatable()
        const res = await rotate(app, await rotateBody(keypair, { orgEnvelope: 'org-wrapped-new-ak' }))
        expect(res.status).toBe(200)
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })
    })

    describe('POST /encryption/upgrade', () => {
      const canarySecret = 'the-v1-content-key-canary-secret'

      const setupV1 = async () => {
        await createUserAndSession(p('u'), p('tok'), p('caller'))
        await insertV2Metadata(p('u'), 'unused', {
          schemeVersion: 1,
          signingKeyNull: true,
          canarySecretHash: await hashSecret(canarySecret),
        })
        await insertDevice(p('caller'), p('u'), { trusted: true })
        await insertEnvelope(p('caller'), p('u'))
      }

      const upgradeBody = async (extra: Record<string, unknown> = {}) => {
        const keypair = await generateSigningKeypair()
        return {
          nonce: await issueNonce(p('tok'), p('caller'), 'upgrade'),
          possessionProof: canarySecret,
          envelopes: [{ deviceId: p('caller'), wrappedCK: 'new-ak', attestation: 'att' }],
          wrappedKeys: [
            { keyId: initialKeyId, wrappedKey: 'fresh-dek-0' },
            { keyId: legacyKeyId, wrappedKey: 'absorbed-v1-ck' },
          ],
          primaryKeyId: initialKeyId,
          canaryIv: 'v2-iv',
          canaryCtext: 'v2-ctext',
          signingPublicKey: await exportSigningPublicKey(keypair),
          kdfSalt: 'v2-salt',
          ...recoverySlot,
          ...extra,
        }
      }

      const upgrade = async (
        target: Pick<ReturnType<typeof createEncryptionRoutes>, 'handle'>,
        body: Awaited<ReturnType<typeof upgradeBody>>,
      ) =>
        target.handle(
          new Request(`${baseUrl}/encryption/upgrade`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('caller')),
            body: JSON.stringify(body),
          }),
        )

      it('rejects an upgrade missing orgEnvelope when escrow is enabled (400)', async () => {
        await setupV1()
        const res = await upgrade(escrowApp, await upgradeBody())
        expect(res.status).toBe(400)
        expect((await res.json()).error).toContain('orgEnvelope')
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })

      it('persists the org envelope wrapping the NEW AK when provided', async () => {
        await setupV1()
        const res = await upgrade(escrowApp, await upgradeBody({ orgEnvelope: 'org-wrapped-migrated-ak' }))
        expect(res.status).toBe(200)
        const row = await orgEnvelopeRow(p('u'))
        expect(row?.wrappedAk).toBe('org-wrapped-migrated-ak')
      })

      it('never persists an orgEnvelope when escrow is disabled', async () => {
        await setupV1()
        const res = await upgrade(app, await upgradeBody({ orgEnvelope: 'org-wrapped-migrated-ak' }))
        expect(res.status).toBe(200)
        expect(await orgEnvelopeRow(p('u'))).toBeNull()
      })
    })
  })

  // ─── canary metadata (v2 shape) ─────────────────────────────────────

  describe('GET /encryption/canary — v2 metadata', () => {
    it('returns the full EncryptionMetadataResponse for a v2 account', async () => {
      const keypair = await generateSigningKeypair()
      const signingPublicKey = await exportSigningPublicKey(keypair)
      await createUserAndSession(p('u'), p('tok'))
      await insertV2Metadata(p('u'), signingPublicKey)

      const res = await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scheme_version).toBe(2)
      expect(body.primary_key_id).toBe(initialKeyId)
      expect(body.key_version).toBe(1)
      expect(body.signing_public_key).toBe(signingPublicKey)
      expect(body.kdf_salt).toBe('salt-test')
      expect(body.recovery_ecdh_public_key).toBe(recoverySlot.recoveryEcdhPublicKey)
      expect(body.recovery_mlkem_public_key).toBe(recoverySlot.recoveryMlkemPublicKey)
      expect(body.recovery_wrapped_ak).toBe(recoverySlot.recoveryWrappedAK)
    })

    it('returns null recovery fields for a pre-flip v1 account', async () => {
      await createUserAndSession(p('u'), p('tok'))
      await insertV2Metadata(p('u'), 'unused', { schemeVersion: 1, signingKeyNull: true })

      const res = await app.handle(new Request(`${baseUrl}/encryption/canary`, { headers: authHeaders(p('tok')) }))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.scheme_version).toBe(1)
      expect(body.recovery_ecdh_public_key).toBeNull()
      expect(body.recovery_mlkem_public_key).toBeNull()
      expect(body.recovery_wrapped_ak).toBeNull()
    })
  })
  // ─── Device–session binding (THU-873) ───────────────────────────────

  describe('device–session binding', () => {
    const bindChallenge = (deviceId: string) =>
      app.handle(new Request(`${baseUrl}/devices/me/bind-challenge`, { headers: authHeaders(p('tok'), deviceId) }))

    const bind = (deviceId: string, nonce: string) =>
      app.handle(
        new Request(`${baseUrl}/devices/me/bind`, {
          method: 'POST',
          headers: authHeaders(p('tok'), deviceId),
          body: JSON.stringify({ deviceId, nonce }),
        }),
      )

    const sessionDeviceId = async (): Promise<string | null> => {
      const [row] = await db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, `session-${p('u')}`))
      return row.deviceId
    }

    it('an unbound session cannot obtain a trust challenge (fail-closed)', async () => {
      // The THU-873 core: this is the shape the attack spec exercises.
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('victim'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=rotate`, {
          headers: authHeaders(p('tok'), p('victim')),
        }),
      )

      expect(res.status).toBe(403)
      expect((await res.json()).error).toBe('Session is not bound to a device')
    })

    it('a session bound to one device cannot act as another', async () => {
      await createUserAndSession(p('u'), p('tok'), p('mine'))
      await insertDevice(p('mine'), p('u'), { trusted: true })
      await insertDevice(p('victim'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=rotate`, {
          headers: authHeaders(p('tok'), p('victim')),
        }),
      )

      expect(res.status).toBe(403)
      expect((await res.json()).error).toBe('X-Device-ID does not match the authenticated device')
    })

    it('does not reveal whether a spoofed device id exists (mismatch is checked first)', async () => {
      await createUserAndSession(p('u'), p('tok'), p('mine'))
      await insertDevice(p('mine'), p('u'), { trusted: true })

      const unknown = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=rotate`, {
          headers: authHeaders(p('tok'), p('nope')),
        }),
      )

      // 403 (not 404): an existing and a non-existing sibling are indistinguishable.
      expect(unknown.status).toBe(403)
    })

    it('binds a re-authenticated session end to end, restoring its authority', async () => {
      // The liveness half: a device whose session expired must be able to work
      // again without re-approval.
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('d'), p('u'), { trusted: true, publicKey: keys.publicKeyBase64 })

      const challenge = await bindChallenge(p('d'))
      expect(challenge.status).toBe(200)
      const { sealed } = await challenge.json()

      const nonce = await openSealed(keys.privateKey, sealed)
      const bound = await bind(p('d'), nonce)
      expect(bound.status).toBe(200)
      expect(await sessionDeviceId()).toBe(p('d'))

      const challengeAfter = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=rotate`, { headers: authHeaders(p('tok'), p('d')) }),
      )
      expect(challengeAfter.status).toBe(200)
    })

    it('never returns the bind nonce in the clear', async () => {
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('d'), p('u'), { trusted: true, publicKey: keys.publicKeyBase64 })

      const challenge = await bindChallenge(p('d'))
      const body = await challenge.json()
      const [stored] = await db
        .select()
        .from(challengeNoncesTable)
        .where(eq(challengeNoncesTable.userId, p('u')))

      expect(stored.operation).toBe('bind')
      expect(JSON.stringify(body)).not.toContain(stored.nonce)
    })

    it('rejects a bind nonce that was not opened with the device key', async () => {
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('d'), p('u'), { trusted: true, publicKey: keys.publicKeyBase64 })

      await bindChallenge(p('d'))
      const res = await bind(p('d'), 'guessed-nonce')

      expect(res.status).toBe(403)
      expect(await sessionDeviceId()).toBeNull()
    })

    it('consumes a bind nonce exactly once', async () => {
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('d'), p('u'), { trusted: true, publicKey: keys.publicKeyBase64 })

      const { sealed } = await (await bindChallenge(p('d'))).json()
      const nonce = await openSealed(keys.privateKey, sealed)

      expect((await bind(p('d'), nonce)).status).toBe(200)
      await bindSession(p('u'), null)
      expect((await bind(p('d'), nonce)).status).toBe(403)
      expect(await sessionDeviceId()).toBeNull()
    })

    it('will not issue a bind challenge for a revoked, unknown, or keyless device', async () => {
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('revoked'), p('u'), { trusted: false, revokedAt: now, publicKey: keys.publicKeyBase64 })
      await insertDevice(p('bridge'), p('u'), { trusted: true, keyless: true })

      expect((await bindChallenge(p('revoked'))).status).toBe(403)
      expect((await bindChallenge(p('missing'))).status).toBe(404)
      // A bridge has no key material to seal to, so it can never bind — and never
      // needs to, since nothing keyless calls a caller-resolving route.
      expect((await bindChallenge(p('bridge'))).status).toBe(409)
    })

    it('cannot mint a bind nonce through the cleartext challenge route', async () => {
      // Domain separation: `bind` is deliberately absent from challengeOperations,
      // so the route that returns nonces in the clear cannot produce one.
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/challenge?operation=bind`, { headers: authHeaders(p('tok'), p('d')) }),
      )

      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('Invalid operation')
    })

    it('refuses to rebind a session that already points at another device', async () => {
      // Without the conflict check the route answers 200 while the session stays
      // bound to `mine` — and the client caches that lie against its bearer
      // (`ensureSessionBound`), so it never retries the handshake.
      const keys = await createDeviceKeys()
      await createUserAndSession(p('u'), p('tok'), p('mine'))
      await insertDevice(p('mine'), p('u'), { trusted: true })
      await insertDevice(p('other'), p('u'), { trusted: true, publicKey: keys.publicKeyBase64 })

      const { sealed } = await (await bindChallenge(p('other'))).json()
      const nonce = await openSealed(keys.privateKey, sealed)
      const res = await bind(p('other'), nonce)

      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ code: 'SESSION_DEVICE_MISMATCH' })
      expect(await sessionDeviceId()).toBe(p('mine'))
    })

    it('POST /devices does not bind a session to an already-trusted device', async () => {
      // The rebind hole: this branch takes an unverified client-supplied id, so
      // linking here would let any session inherit any trusted device.
      await createUserAndSession(p('u'), p('tok'))
      await insertDevice(p('victim'), p('u'), { trusted: true })
      await insertEnvelope(p('victim'), p('u'))

      const res = await app.handle(
        new Request(`${baseUrl}/devices`, {
          method: 'POST',
          headers: authHeaders(p('tok')),
          body: JSON.stringify({
            deviceId: p('victim'),
            publicKey: 'attacker-pk',
            mlkemPublicKey: 'attacker-mlkem-pk',
          }),
        }),
      )

      expect(res.status).toBe(200)
      expect(await sessionDeviceId()).toBeNull()
    })
  })

  // ─── Security notifications + step-up request (THU-875) ─────────────

  describe('security notifications (THU-875)', () => {
    it('emails device-approved (with both device names) when an approval flips trusted', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('caller'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('caller'), p('u'), { trusted: true })
      await insertEnvelope(p('caller'), p('u'))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('caller'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('caller')),
          body: JSON.stringify({
            wrappedCK: 'target-ak',
            attestation: await deviceAttestationFor(keypair, p('target')),
            proof,
          }),
        }),
      )
      expect(response.status).toBe(200)

      await flushNotifications()
      expect(sentEmails.map((e) => e.kind)).toEqual(['device-approved'])
      expect(sentEmails[0]!.params.email).toBe(`${p('u')}@test.com`)
    })

    it('emails recovery-phrase-used when a device self-approves (recovery flow)', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('target'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('target'), p('u'))

      const proof = await proofFor(p('tok'), p('target'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('target')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('target')),
          body: JSON.stringify({ wrappedCK: 'self-ak', attestation: 'att', proof }),
        }),
      )
      expect(response.status).toBe(200)

      await flushNotifications()
      expect(sentEmails.map((e) => e.kind)).toEqual(['recovery-phrase-used'])
    })

    it('does NOT email when an already-trusted device re-keys its own envelope', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'), { trusted: true })
      await insertEnvelope(p('d'), p('u'))

      const proof = await proofFor(p('tok'), p('d'), 'approve', keypair)
      const response = await app.handle(
        new Request(`${baseUrl}/devices/${p('d')}/envelope`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          body: JSON.stringify({ wrappedCK: 're-keyed-ak', attestation: 'att', proof }),
        }),
      )
      expect(response.status).toBe(200)

      await flushNotifications()
      expect(sentEmails).toEqual([])
    })

    it('emails bridge-connected on FIRST bridge registration only', async () => {
      await createUserAndSession(p('u'), p('tok'))

      const register = () =>
        app.handle(
          new Request(`${baseUrl}/devices/bridge`, {
            method: 'POST',
            headers: authHeaders(p('tok')),
            body: JSON.stringify({ nodeId: 'node-abc', name: 'Home server' }),
          }),
        )
      expect((await register()).status).toBe(200)
      expect((await register()).status).toBe(200)

      await flushNotifications()
      expect(sentEmails.map((e) => e.kind)).toEqual(['bridge-connected'])
      expect(sentEmails[0]!.params.deviceName).toBe('Home server')
    })
  })

  describe('POST /encryption/step-up/request (THU-875)', () => {
    it('mints a code and emails it with the requesting device name', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/step-up/request`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
        }),
      )
      expect(res.status).toBe(200)
      expect(sentEmails.map((e) => e.kind)).toEqual(['step-up-code'])
      const { action, code, email } = sentEmails[0]!.params as { action: string; code: string; email: string }
      expect(email).toBe(`${p('u')}@test.com`)
      expect(code).toMatch(/^\d{8}$/)
      // The email must name the action it authorizes, or it carries the wrong copy.
      expect(action).toBe('recovery-phrase-change')

      // And the minted code actually opens the rotate gate: verified end-to-end
      // by the rotate suite; here just confirm the row exists via a check call.
      expect(await verifyStepUpOtp(db, 'recovery-phrase-change', `${p('u')}@test.com`, code)).toBe('valid')
    })

    /**
     * THU-875 regression. The code used to live under better-auth's
     * `email-verification` OTP type, which put it on the row that the
     * UNAUTHENTICATED `POST /email-otp/check-verification-otp` reads — anyone
     * knowing the address could burn its three attempts and durably block the
     * owner's phrase change. Better-auth builds identifiers as
     * `${type}-otp-${email}` over a closed type enum, so an identifier outside
     * that grammar is unreachable from every one of its routes.
     */
    it('stores the code under an identifier better-auth cannot address', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const res = await app.handle(
        new Request(`${baseUrl}/encryption/step-up/request`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
        }),
      )
      expect(res.status).toBe(200)
      const { code } = sentEmails[0]!.params as { code: string }

      const email = `${p('u')}@test.com`
      const rows = await db
        .select()
        .from(verification)
        .where(eq(verification.identifier, stepUpIdentifier('recovery-phrase-change', email)))
      expect(rows).toHaveLength(1)
      expect(rows[0]!.value).toBe(`${code}:0`)

      // The unauthenticated check endpoint cannot name the row under ANY type
      // its enum admits — not even with the correct code in hand.
      for (const type of ['email-verification', 'sign-in', 'forget-password', 'change-email'] as const) {
        await expect(auth.api.checkVerificationOTP({ body: { email, type, otp: code } })).rejects.toThrow()
      }
      // And a burst of unauthenticated guesses at every nameable type leaves
      // our attempt budget untouched — the whole point of the namespace.
      for (let attempt = 0; attempt < 4; attempt++) {
        await auth.api
          .checkVerificationOTP({ body: { email, type: 'email-verification', otp: '00000000' } })
          .catch(() => {})
      }
      expect(await verifyStepUpOtp(db, 'recovery-phrase-change', email, code)).toBe('valid')
    })

    it('cools down repeat requests (429) and refuses untrusted devices (403)', async () => {
      const keypair = await generateSigningKeypair()
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), await exportSigningPublicKey(keypair))
      await insertDevice(p('d'), p('u'), { trusted: true })

      const request = () =>
        app.handle(
          new Request(`${baseUrl}/encryption/step-up/request`, {
            method: 'POST',
            headers: authHeaders(p('tok'), p('d')),
          }),
        )
      expect((await request()).status).toBe(200)
      expect((await request()).status).toBe(429)

      await createUserAndSession(p('u2'), p('tok2'), p('d2'))
      await insertDevice(p('d2'), p('u2'))
      const untrusted = await app.handle(
        new Request(`${baseUrl}/encryption/step-up/request`, {
          method: 'POST',
          headers: authHeaders(p('tok2'), p('d2')),
        }),
      )
      expect(untrusted.status).toBe(403)
    })

    const v1CanarySecret = 'the-v1-content-key-canary-secret'

    /** Ask for a code as the pending device `d`, optionally showing a possession proof. */
    const requestCodeAsPending = (possessionProof?: string) =>
      app.handle(
        new Request(`${baseUrl}/encryption/step-up/request`, {
          method: 'POST',
          headers: authHeaders(p('tok'), p('d')),
          ...(possessionProof !== undefined && { body: JSON.stringify({ possessionProof }) }),
        }),
      )

    it('mints a code for a pending device only while the account is still on scheme 1', async () => {
      const request = () => requestCodeAsPending(v1CanarySecret)
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), 'unused', {
        schemeVersion: 1,
        signingKeyNull: true,
        canarySecretHash: await hashSecret(v1CanarySecret),
      })
      await insertDevice(p('d'), p('u'))

      expect((await request()).status).toBe(200)
      expect(sentEmails.map((e) => e.kind)).toEqual(['step-up-code'])
      // The email names the grant this code buys, not a phrase change.
      expect((sentEmails[0]!.params as { action: string }).action).toBe('v1-phrase-recovery')

      await db
        .update(encryptionMetadataTable)
        .set({ schemeVersion: 2 })
        .where(eq(encryptionMetadataTable.userId, p('u')))
      expect((await request()).status).toBe(403)
    })

    it.each([
      ['a denied device', { approvalPending: false }],
      ['a pending bridge', { deviceType: 'bridge' as const }],
      ['a pending CLI device', { deviceType: 'cli' as const }],
    ])('refuses %s on a scheme-1 account', async (_label, change) => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), 'unused', {
        schemeVersion: 1,
        signingKeyNull: true,
        canarySecretHash: await hashSecret(v1CanarySecret),
      })
      await insertDevice(p('d'), p('u'))
      await db
        .update(devicesTable)
        .set(change)
        .where(eq(devicesTable.id, p('d')))

      const response = await requestCodeAsPending(v1CanarySecret)

      expect(response.status).toBe(403)
      expect(sentEmails).toEqual([])
    })

    it.each([
      ['no possession proof', undefined],
      ['a wrong possession proof', 'not-the-canary-secret'],
    ])('emails nothing to a pending device with %s', async (_label, possessionProof) => {
      await createUserAndSession(p('u'), p('tok'), p('d'))
      await insertV2Metadata(p('u'), 'unused', {
        schemeVersion: 1,
        signingKeyNull: true,
        canarySecretHash: await hashSecret(v1CanarySecret),
      })
      await insertDevice(p('d'), p('u'))

      const response = await requestCodeAsPending(possessionProof)

      expect(response.status).toBe(403)
      expect(sentEmails).toEqual([])
    })
  })
})
