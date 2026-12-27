/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user as userTable } from '@/db/auth-schema'
import { encryptionMetadataTable, envelopesTable } from '@/db/encryption-schema'
import { devicesTable } from '@/db/powersync-schema'
import { createTestDb } from '@/test-utils/db'
import { legacyKeyId } from '@shared/e2ee-types'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  consumeChallengeNonce,
  deleteEnvelopesOfRevokedDevices,
  deleteExpiredOrConsumedNonces,
  flipSchemeToV2,
  getEncryptionMetadata,
  getOrgEnvelope,
  getWrappedKey,
  insertWrappedKey,
  issueChallengeNonce,
  listWrappedKeys,
  setPrimaryKeyId,
  updateWrappedKey,
  upsertOrgEnvelope,
} from './encryption'
import { challengeNoncesTable } from '@/db/encryption-schema'

const counterKey = Symbol.for('dal-encryption-test-runId')
;(globalThis as Record<symbol, number>)[counterKey] ??= 0

describe('DAL: encryption', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>['db']
  let cleanup: () => Promise<void>
  let userId: string

  beforeEach(async () => {
    const rid = ++(globalThis as Record<symbol, number>)[counterKey]
    const testEnv = await createTestDb()
    db = testEnv.db
    cleanup = testEnv.cleanup
    userId = `dal-enc-${rid}-user`
    const now = new Date()
    await db.insert(userTable).values({
      id: userId,
      name: 'U',
      email: `${userId}@test.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
  })

  afterEach(async () => {
    if (cleanup) {
      await cleanup()
    }
  })

  describe('wrapped keys', () => {
    it('insertWrappedKey is mint-only (ON CONFLICT DO NOTHING)', async () => {
      await insertWrappedKey(db, { userId, keyId: '0', wrappedKey: 'first' })
      await insertWrappedKey(db, { userId, keyId: '0', wrappedKey: 'second' })
      const key = await getWrappedKey(db, userId, '0')
      expect(key?.wrappedKey).toBe('first')
    })

    it('updateWrappedKey overwrites an existing key and returns the row', async () => {
      await insertWrappedKey(db, { userId, keyId: '0', wrappedKey: 'first' })
      const updated = await updateWrappedKey(db, userId, '0', 'rewrapped')
      expect(updated).toHaveLength(1)
      const key = await getWrappedKey(db, userId, '0')
      expect(key?.wrappedKey).toBe('rewrapped')
    })

    it('updateWrappedKey matches 0 rows for an unknown key_id', async () => {
      const updated = await updateWrappedKey(db, userId, 'nope', 'x')
      expect(updated).toHaveLength(0)
    })

    it('listWrappedKeys returns the full keyring', async () => {
      await insertWrappedKey(db, { userId, keyId: '0', wrappedKey: 'a' })
      await insertWrappedKey(db, { userId, keyId: 'v1', wrappedKey: 'b' })
      const keys = await listWrappedKeys(db, userId)
      expect(keys.map((k) => k.keyId).sort()).toEqual(['0', 'v1'])
    })
  })

  describe('envelopes of revoked devices', () => {
    it('deletes only the envelopes whose device is revoked', async () => {
      await db.insert(devicesTable).values([
        { id: `${userId}-live`, userId },
        { id: `${userId}-revoked`, userId, revokedAt: new Date() },
      ])
      await db.insert(envelopesTable).values([
        { deviceId: `${userId}-live`, userId, wrappedCk: 'a' },
        { deviceId: `${userId}-revoked`, userId, wrappedCk: 'b' },
      ])

      await deleteEnvelopesOfRevokedDevices(db)

      const left = await db.select({ deviceId: envelopesTable.deviceId }).from(envelopesTable)
      expect(left).toEqual([{ deviceId: `${userId}-live` }])
    })
  })

  describe('org envelopes', () => {
    it('getOrgEnvelope returns null when no envelope exists', async () => {
      expect(await getOrgEnvelope(db, userId)).toBeNull()
    })

    it('upsertOrgEnvelope inserts then replaces the single per-user row', async () => {
      await upsertOrgEnvelope(db, { userId, wrappedAk: 'wrapped-1' })
      expect(await getOrgEnvelope(db, userId)).toEqual({ wrappedAk: 'wrapped-1' })

      await upsertOrgEnvelope(db, { userId, wrappedAk: 'wrapped-2' })
      expect(await getOrgEnvelope(db, userId)).toEqual({ wrappedAk: 'wrapped-2' })
    })
  })

  describe('challenge nonces', () => {
    it('consumeChallengeNonce returns the binding exactly once', async () => {
      const { nonce } = await issueChallengeNonce(db, { userId, operation: 'approve', deviceId: 'd1', ttlMs: 60_000 })
      const first = await consumeChallengeNonce(db, nonce)
      expect(first).toEqual({ userId, operation: 'approve', deviceId: 'd1' })
      const second = await consumeChallengeNonce(db, nonce)
      expect(second).toBeNull()
    })

    it('consumeChallengeNonce rejects an expired nonce', async () => {
      const { nonce } = await issueChallengeNonce(db, { userId, operation: 'rotate', deviceId: 'd1', ttlMs: -1000 })
      expect(await consumeChallengeNonce(db, nonce)).toBeNull()
    })

    it('deleteExpiredOrConsumedNonces sweeps consumed and expired rows, keeping live ones', async () => {
      const consumed = await issueChallengeNonce(db, { userId, operation: 'approve', deviceId: 'd1', ttlMs: 60_000 })
      const expired = await issueChallengeNonce(db, { userId, operation: 'approve', deviceId: 'd1', ttlMs: -1000 })
      const live = await issueChallengeNonce(db, { userId, operation: 'approve', deviceId: 'd1', ttlMs: 60_000 })
      await consumeChallengeNonce(db, consumed.nonce)

      await deleteExpiredOrConsumedNonces(db)

      const remaining = (
        await db.select().from(challengeNoncesTable).where(eq(challengeNoncesTable.userId, userId))
      ).map((r) => r.nonce)
      expect(remaining).not.toContain(consumed.nonce)
      expect(remaining).not.toContain(expired.nonce)
      // The positive half, and the point of the test: an unconsumed, unexpired
      // nonce must SURVIVE. Without it a sweep that lost its WHERE clause and
      // deleted every row would pass on the two assertions above alone.
      expect(remaining).toEqual([live.nonce])
    })
  })

  describe('metadata + scheme flip', () => {
    const insertV1Metadata = async () => {
      await db.insert(encryptionMetadataTable).values({
        userId,
        canaryIv: 'iv',
        canaryCtext: 'ctext',
        canarySecretHash: 'hash',
        schemeVersion: 1,
        createdAt: new Date(),
      })
    }

    it('getEncryptionMetadata returns the v2 shape incl. retained canarySecretHash', async () => {
      await insertV1Metadata()
      const metadata = await getEncryptionMetadata(db, userId)
      expect(metadata?.schemeVersion).toBe(1)
      expect(metadata?.primaryKeyId).toBe('0')
      expect(metadata?.keyVersion).toBe(1)
      expect(metadata?.canarySecretHash).toBe('hash')
      expect(metadata?.signingPublicKey).toBeNull()
      expect(metadata?.recoveryEcdhPublicKey).toBeNull()
      expect(metadata?.recoveryMlkemPublicKey).toBeNull()
      expect(metadata?.recoveryWrappedAk).toBeNull()
      expect(metadata?.recoveryAttestation).toBeNull()
    })

    /**
     * THU-876: an invariant guard, not a request validator — every route that
     * reaches this column already constrains the id, so this is unreachable
     * today and exists so a future caller trips here instead of shipping a
     * primary pointer at the decrypt-only `"v1"` slot.
     */
    it('setPrimaryKeyId refuses a non-mintable key_id', async () => {
      await insertV1Metadata()
      for (const keyId of [legacyKeyId, '01', '1'.repeat(16), '']) {
        await expect(setPrimaryKeyId(db, userId, keyId)).rejects.toThrow('non-mintable primary key_id')
      }
      const metadata = await getEncryptionMetadata(db, userId)
      expect(metadata?.primaryKeyId).toBe('0')

      await setPrimaryKeyId(db, userId, '7')
      expect((await getEncryptionMetadata(db, userId))?.primaryKeyId).toBe('7')
    })

    it('flipSchemeToV2 CAS succeeds once and returns null on a second flip', async () => {
      await insertV1Metadata()
      const flip = () =>
        flipSchemeToV2(db, {
          userId,
          canaryIv: 'v2-iv',
          canaryCtext: 'v2-ctext',
          signingPublicKey: 'spki',
          kdfSalt: 'salt',
          primaryKeyId: '0',
          recoveryEcdhPublicKey: 'r-ecdh',
          recoveryMlkemPublicKey: 'r-mlkem',
          recoveryWrappedAk: 'r-wrapped',
          recoveryAttestation: 'r-attestation',
        })

      const first = await flip()
      expect(first?.schemeVersion).toBe(2)
      expect(first?.keyVersion).toBe(2)

      const second = await flip()
      expect(second).toBeNull()

      const [row] = await db
        .select()
        .from(encryptionMetadataTable)
        .where(and(eq(encryptionMetadataTable.userId, userId)))
      expect(row.schemeVersion).toBe(2)
      expect(row.signingPublicKey).toBe('spki')
      expect(row.recoveryEcdhPublicKey).toBe('r-ecdh')
      expect(row.recoveryMlkemPublicKey).toBe('r-mlkem')
      expect(row.recoveryWrappedAk).toBe('r-wrapped')
    })
  })
})
