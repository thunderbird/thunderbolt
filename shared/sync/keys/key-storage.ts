/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isMintableKeyId, type KeyId, type WrappedKeyEntry } from '../../e2ee-types'
import { StorageError } from '../crypto/errors'
import { type KeyringAnchor } from '../crypto/keyring-anchor'
import { decryptBytes, deriveMlKemAtRestKey, encryptBytes, type EncryptedBytes } from '../crypto/primitives'
import { captureKeyStorageLifetime, invalidateEncryptionOperations } from './lifetime'
import {
  withKeyStoreLock,
  type KeyStoreEntry,
  type KeyStoreLock,
  type KeyStoreLocks,
  type KeyStore,
  type KeyStoreValue,
} from './store'

const privateKeyId = 'thunderbolt_private_key'
const publicKeyId = 'thunderbolt_public_key'
const mlkemPublicKeyId = 'thunderbolt_mlkem_public_key'
const mlkemSecretKeyId = 'thunderbolt_mlkem_secret_key'
const akId = 'thunderbolt_ak'
const akKeyVersionId = 'thunderbolt_ak_key_version'
const dekIdPrefix = 'thunderbolt_dek_'
const primaryKeyIdId = 'thunderbolt_primary_key_id'
const keyVersionId = 'thunderbolt_key_version'
const keyringAnchorId = 'thunderbolt_keyring_anchor'
const akUnverifiedId = 'thunderbolt_ak_unverified'
/**
 * The v1 content key, left in place by the IndexedDB backend's non-destructive db bump. v2
 * never WRITES this entry — it exists only so the v1->v2 migrator can prefer the
 * CK this device already holds over the one the server offers (THU-877).
 */
const legacyCkId = 'thunderbolt_ck'

const dekEntryId = (keyId: KeyId): string => `${dekIdPrefix}${keyId}`

export type StoredKeyPair = {
  ecdhPrivateKey: CryptoKey
  ecdhPublicKey: CryptoKey
  mlkemPublicKey: Uint8Array
  mlkemSecretKey: Uint8Array
}

/**
 * The keyring rules, written once against a storage backend and its lock. Construction touches
 * neither; the app binds IndexedDB and Web Locks, the CLI binds files.
 */
export const createKeyStorage = (store: KeyStore, locks: KeyStoreLocks) => {
  const putEntries = (entries: KeyStoreEntry[], assertCurrent = captureKeyStorageLifetime()): Promise<void> =>
    store.put(entries, assertCurrent)

  const putValue = (id: string, value: KeyStoreValue, assertCurrent = captureKeyStorageLifetime()): Promise<void> =>
    putEntries([{ id, value }], assertCurrent)

  const getEntries = (ids: string[]): Promise<Array<KeyStoreValue | null>> => store.get(ids)

  const getValue = async <T extends KeyStoreValue>(id: string): Promise<T | null> => {
    const [value] = await store.get([id])
    return (value as T) ?? null
  }

  // =============================================================================
  // Key pair (ECDH P-256 + ML-KEM-768)
  // =============================================================================

  /**
   * Store both ECDH and ML-KEM key pairs (single atomic transaction).
   * The ML-KEM secret key is encrypted at rest under a self-ECDH-derived AES-GCM
   * key (THU-427) — only `{iv, ciphertext}` ever touches the store.
   */
  const storeKeyPair = async (
    ecdhPrivateKey: CryptoKey,
    ecdhPublicKey: CryptoKey,
    mlkemPublicKey: Uint8Array,
    mlkemSecretKey: Uint8Array,
  ): Promise<void> => {
    const assertCurrent = captureKeyStorageLifetime()
    const atRestKey = await deriveMlKemAtRestKey(ecdhPublicKey, ecdhPrivateKey)
    const encryptedSecret = await encryptBytes(mlkemSecretKey, atRestKey)
    return putEntries(
      [
        { id: privateKeyId, value: ecdhPrivateKey },
        { id: publicKeyId, value: ecdhPublicKey },
        { id: mlkemPublicKeyId, value: mlkemPublicKey },
        { id: mlkemSecretKeyId, value: encryptedSecret },
      ],
      assertCurrent,
    )
  }

  /**
   * Get both key pairs (single transaction). Returns null if any
   * key is missing.
   *
   * WS1.5 read-migration: v1 stored the ML-KEM secret as PLAINTEXT bytes. When a
   * raw `Uint8Array` is found, reads use it as-is. Passing the held origin-wide
   * lock also migrates it to encrypted-at-rest storage. Ordinary readers cannot
   * race a key-store wipe by silently publishing a delayed read migration.
   */
  const getKeyPair = async (lock?: KeyStoreLock): Promise<StoredKeyPair | null> => {
    const assertCurrent = captureKeyStorageLifetime()
    const [ecdhPrivateKey, ecdhPublicKey, mlkemPublicKey, storedSecret] = await getEntries([
      privateKeyId,
      publicKeyId,
      mlkemPublicKeyId,
      mlkemSecretKeyId,
    ])
    if (!ecdhPrivateKey || !ecdhPublicKey || !mlkemPublicKey || !storedSecret) {
      return null
    }
    const atRestKey = await deriveMlKemAtRestKey(ecdhPublicKey as CryptoKey, ecdhPrivateKey as CryptoKey)

    if (storedSecret instanceof Uint8Array) {
      if (lock) {
        const encryptedSecret = await encryptBytes(storedSecret, atRestKey)
        await putValue(mlkemSecretKeyId, encryptedSecret, assertCurrent)
      }
      return {
        ecdhPrivateKey: ecdhPrivateKey as CryptoKey,
        ecdhPublicKey: ecdhPublicKey as CryptoKey,
        mlkemPublicKey: mlkemPublicKey as Uint8Array,
        mlkemSecretKey: storedSecret,
      }
    }

    const mlkemSecretKey = await decryptBytes(storedSecret as EncryptedBytes, atRestKey)
    return {
      ecdhPrivateKey: ecdhPrivateKey as CryptoKey,
      ecdhPublicKey: ecdhPublicKey as CryptoKey,
      mlkemPublicKey: mlkemPublicKey as Uint8Array,
      mlkemSecretKey,
    }
  }

  // =============================================================================
  // AK (non-extractable wrap-only AES-GCM CryptoKey) + wrapped DEK keyring
  // (base64 blobs)
  // =============================================================================

  /**
   * Store the account key together with what its envelope sealed: the
   * `key_version` (null for an unversioned 0x02 envelope) and the primary key_id.
   * One transaction, so the stored epoch and pointer describe the stored AK
   * (except a non-mintable pointer, below), and a crash cannot leave a new AK next
   * to the old primary. A non-mintable
   * pointer is not written; the one in force is kept (see `storePrimaryKeyId`).
   */
  const storeAK = async (ak: CryptoKey, sealed: { keyVersion: number | null; primaryKeyId: KeyId }): Promise<void> => {
    const entries: KeyStoreEntry[] = [
      { id: akId, value: ak },
      { id: akKeyVersionId, value: String(sealed.keyVersion ?? 0) },
    ]
    if (isMintableKeyId(sealed.primaryKeyId)) {
      entries.push({ id: primaryKeyIdId, value: sealed.primaryKeyId })
    }
    return putEntries(entries)
  }

  /** Get the account key. */
  const getAK = async (): Promise<CryptoKey | null> => getValue<CryptoKey>(akId)

  /**
   * The `key_version` sealed with the stored AK: the floor below which this device
   * refuses an envelope. 0 when the AK came from an unversioned envelope, null
   * when none was ever recorded.
   */
  const getAKKeyVersion = async (): Promise<number | null> => {
    const stored = await getValue<string>(akKeyVersionId)
    return stored === null ? null : Number(stored)
  }

  /**
   * The v1 content key this device kept from before the upgrade, or null when it
   * has none (key store wiped, or a device that never completed v1 setup).
   *
   * Read-only and deliberately never written by v2. It is the one piece of legacy
   * key material a malicious server cannot influence, which is what lets
   * `migrateToV2` absorb a CK it has not been handed (THU-877). Survival across the
   * scheme bump is an invariant with a committed test — see the `dbVersion` note in
   * `src/crypto/key-storage.ts` and `key-storage.test.ts`.
   */
  const getLegacyCK = async (): Promise<CryptoKey | null> => getValue<CryptoKey>(legacyCkId)

  /**
   * Store one DEK as its wrapped base64 blob (NOT a CryptoKey — see `wrapDEK` for
   * the format, which binds the key_id as AAD). The SharedWorker reads wrapped
   * blobs + the AK and unwraps on demand, keeping the AK as the keyring gate.
   */
  const storeDEK = async (keyId: KeyId, wrappedBase64: string): Promise<void> =>
    putValue(dekEntryId(keyId), wrappedBase64)

  /** Get one DEK's wrapped base64 blob by key_id, or null when not staged. */
  const getDEK = async (keyId: KeyId): Promise<string | null> => getValue<string>(dekEntryId(keyId))

  /** Stage the full wrapped-DEK keyring in one atomic transaction (§3 pre-staging). */
  const stageWrappedDEKs = async (entries: WrappedKeyEntry[]): Promise<void> =>
    putEntries(entries.map(({ keyId, wrappedKey }) => ({ id: dekEntryId(keyId), value: wrappedKey })))

  /** List every staged DEK (enumerates `thunderbolt_dek_*` entries). */
  const listDEKs = async (): Promise<WrappedKeyEntry[]> => {
    const entries = await store.list(dekIdPrefix)
    return entries.map(({ id, value }) => ({ keyId: id.slice(dekIdPrefix.length), wrappedKey: value as string }))
  }

  /**
   * Drop every staged DEK whose key_id is not in `keepKeyIds` — keeps the local
   * keyring a mirror of the server's rather than an ever-growing superset.
   *
   * `stageWrappedDEKs` only ever puts, so a key_id that leaves the server-side
   * keyring left a stale wrapped blob behind forever. Resolving one yields an
   * `unwrap-failed` that the key-request responder answers with a refresh + re-stage
   * that cannot remove it either, so it just re-fails on a cooldown (THU-871).
   */
  const pruneStagedDEKs = async (keepKeyIds: KeyId[]): Promise<void> => {
    const assertCurrent = captureKeyStorageLifetime()
    const keep = new Set(keepKeyIds.map(dekEntryId))
    const staged = await listDEKs()
    const stale = staged.map(({ keyId }) => dekEntryId(keyId)).filter((id) => !keep.has(id))
    if (stale.length === 0) {
      return
    }
    return store.delete(stale, assertCurrent)
  }

  /**
   * Store the primary key_id pointer — the DEK version that encrypts all new writes.
   *
   * INVARIANT: the primary pointer is always a MINTABLE `key_id`. `legacyKeyId`
   * ("v1") is decrypt-only — it never rotates and revocation never re-wraps it —
   * so a pointer at it seals every future write under a key that any v1-era
   * phrase or device opens (THU-876). Enforced here, not only per-caller, because
   * this entry is DURABLE: whatever lands in it steers writes on every later load,
   * long after the response (or the script) that wrote it is gone.
   */
  const storePrimaryKeyId = async (keyId: KeyId): Promise<void> => {
    if (!isMintableKeyId(keyId)) {
      throw new StorageError(`Refusing to store a non-mintable primary key_id: '${keyId}'`)
    }
    return putValue(primaryKeyIdId, keyId)
  }

  /** Get the primary key_id pointer, or null when it was never set. */
  const getPrimaryKeyId = async (): Promise<KeyId | null> => getValue<string>(primaryKeyIdId)

  /**
   * Persist the last encryption-metadata `key_version` this device applied — the
   * baseline for the polled AK-rotation check (plan §2.4 polling transport).
   */
  const storeKeyVersion = async (version: number): Promise<void> => putValue(keyVersionId, String(version))

  /** Get the last applied `key_version`, or null when never recorded. */
  const getKeyVersion = async (): Promise<number | null> => {
    const stored = await getValue<string>(keyVersionId)
    return stored === null ? null : Number(stored)
  }

  // =============================================================================
  // Keyring anchor (local witness to DEK "0"'s material — THU-869)
  // =============================================================================

  /**
   * Persist the local witness to DEK `"0"`'s key material. WRITE-ONCE in spirit:
   * callers mint it only when absent, or re-mint it when it no longer opens under
   * the LOCAL DEK `"0"` (stale format, or a foreign anchor left by a failed wipe).
   *
   * A rewrite driven by anything the SERVER said is a bypass, not an update — see
   * `mintKeyringAnchor`.
   */
  const storeKeyringAnchor = async (anchor: KeyringAnchor): Promise<void> => putValue(keyringAnchorId, anchor)

  /** Get the local DEK `"0"` witness, or null on a device that never minted one. */
  const getKeyringAnchor = async (): Promise<KeyringAnchor | null> => getValue<KeyringAnchor>(keyringAnchorId)

  // =============================================================================
  // Unverified account key
  // =============================================================================

  /**
   * Record that the stored AK was adopted without a continuity check: recovery
   * with a phrase minted before the recovery seal, or an unlock through a legacy
   * passkey slot. Such a key may be the server's own, so the device must not
   * extend trust in it. Only `clearAllKeys` removes the marker.
   */
  const markAKUnverified = async (): Promise<void> => putValue(akUnverifiedId, 'unverified')

  /** Was the stored AK adopted without a continuity check? */
  const isAKUnverified = async (): Promise<boolean> => (await getValue<string>(akUnverifiedId)) !== null

  // =============================================================================
  // Full wipe
  // =============================================================================

  /**
   * Clear all keys (full data wipe / revocation). Enumerates the
   * store rather than deleting a static id list — DEK entries are dynamically
   * named (`thunderbolt_dek_{keyId}`) and would leak otherwise.
   */
  const clearAllKeys = (lock?: KeyStoreLock): Promise<void> => {
    invalidateEncryptionOperations()
    // Cleanup remains available on runtimes where encrypted-sync writers are disabled.
    return lock || !locks.supported() ? store.clear() : withKeyStoreLock(locks, () => store.clear())
  }

  return {
    storeKeyPair,
    getKeyPair,
    storeAK,
    getAK,
    getAKKeyVersion,
    getLegacyCK,
    storeDEK,
    getDEK,
    stageWrappedDEKs,
    listDEKs,
    pruneStagedDEKs,
    storePrimaryKeyId,
    getPrimaryKeyId,
    storeKeyVersion,
    getKeyVersion,
    storeKeyringAnchor,
    getKeyringAnchor,
    markAKUnverified,
    isAKUnverified,
    clearAllKeys,
  }
}

export type KeyStorage = ReturnType<typeof createKeyStorage>
