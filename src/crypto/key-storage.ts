/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isMintableKeyId, type KeyId, type WrappedKeyEntry } from '@shared/e2ee-types'

import { supportsKeyStoreLock, withKeyStoreLock, type KeyStoreLock } from './key-store-lock'
import { StorageError } from '@shared/sync/crypto/errors'
import { type KeyringAnchor } from '@shared/sync/crypto/keyring-anchor'
import { decryptBytes, deriveMlKemAtRestKey, encryptBytes, type EncryptedBytes } from '@shared/sync/crypto/primitives'
import { captureKeyStorageLifetime, invalidateEncryptionOperations } from './key-storage-lifetime'

const dbName = 'thunderbolt-keys'
const storeName = 'keys'
// v2: the ML-KEM secret is encrypted at rest and the single `thunderbolt_ck`
// entry is replaced by `thunderbolt_ak` + dynamic `thunderbolt_dek_{keyId}`.
// The v1→v2 upgrade is NON-DESTRUCTIVE — existing entries (ECDH/ML-KEM key
// pairs) are preserved so a formerly-v1 device keeps its transport keys. A
// leftover v1 plaintext ML-KEM secret is re-encrypted lazily by `getKeyPair`
// (WS1.5 read-migration).
//
// INVARIANT FOR ANY FUTURE SCHEME BUMP: `thunderbolt_keyring_anchor` witnesses
// DEK "0"'s key MATERIAL, which v2 never changes (bootstrap and the v1 upgrade
// mint it once; every AK rotation re-wraps the same key). A v3 that re-mints
// DEK "0" — or any re-key / crypto-shred of it — MUST delete the anchor in the
// same step, or every established device on the account refuses every Account
// Key from then on. See `shared/sync/crypto/keyring-anchor.ts`.
const dbVersion = 2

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
 * The v1 content key, left in place by the non-destructive db bump above. v2
 * never WRITES this entry — it exists only so the v1->v2 migrator can prefer the
 * CK this device already holds over the one the server offers (THU-877).
 */
const legacyCkId = 'thunderbolt_ck'

const dekEntryId = (keyId: KeyId): string => `${dekIdPrefix}${keyId}`

// =============================================================================
// IndexedDB helpers
// =============================================================================

const openDB = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion)
    request.onupgradeneeded = () => {
      // Non-destructive: only create the store when missing. NEVER delete it —
      // the v1→v2 upgrade must preserve the user's transport key pairs.
      const db = request.result
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new StorageError('Failed to open IndexedDB', { cause: request.error }))
  })

/** Open a writer only while the reset lifetime captured before awaiting is current. */
const openCurrentDB = async (assertCurrent: () => void): Promise<IDBDatabase> => {
  const db = await openDB()
  try {
    assertCurrent()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

type StorableValue = CryptoKey | Uint8Array | EncryptedBytes | KeyringAnchor | string

const putValue = async (
  id: string,
  value: StorableValue,
  assertCurrent = captureKeyStorageLifetime(),
): Promise<void> => {
  const db = await openCurrentDB(assertCurrent)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put(value, id)
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError(`Failed to store key: ${id}`, { cause: tx.error }))
    }
  })
}

const getValue = async <T extends StorableValue>(id: string): Promise<T | null> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).get(id)
    request.onsuccess = () => {
      db.close()
      resolve((request.result as T) ?? null)
    }
    request.onerror = () => {
      db.close()
      reject(new StorageError(`Failed to get key: ${id}`, { cause: request.error }))
    }
  })
}

const getEntries = async <T extends StorableValue>(ids: string[]): Promise<Array<T | null>> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const requests = ids.map((id) => store.get(id))
    tx.oncomplete = () => {
      db.close()
      resolve(requests.map((r) => (r.result as T) ?? null))
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError('Failed to get keys', { cause: tx.error }))
    }
  })
}

const putEntries = async (
  entries: Array<{ id: string; value: StorableValue }>,
  assertCurrent = captureKeyStorageLifetime(),
): Promise<void> => {
  const db = await openCurrentDB(assertCurrent)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    for (const { id, value } of entries) {
      store.put(value, id)
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError('Failed to store keys', { cause: tx.error }))
    }
  })
}

// =============================================================================
// Key pair (ECDH P-256 + ML-KEM-768)
// =============================================================================

export type StoredKeyPair = {
  ecdhPrivateKey: CryptoKey
  ecdhPublicKey: CryptoKey
  mlkemPublicKey: Uint8Array
  mlkemSecretKey: Uint8Array
}

/**
 * Store both ECDH and ML-KEM key pairs in IndexedDB (single atomic transaction).
 * The ML-KEM secret key is encrypted at rest under a self-ECDH-derived AES-GCM
 * key (THU-427) — only `{iv, ciphertext}` ever touches the store.
 */
export const storeKeyPair = async (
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
 * Get both key pairs from IndexedDB (single transaction). Returns null if any
 * key is missing.
 *
 * WS1.5 read-migration: v1 stored the ML-KEM secret as PLAINTEXT bytes. When a
 * raw `Uint8Array` is found, reads use it as-is. Passing the held origin-wide
 * lock also migrates it to encrypted-at-rest storage. Ordinary readers cannot
 * race a key-store wipe by silently publishing a delayed read migration.
 */
export const getKeyPair = async (lock?: KeyStoreLock): Promise<StoredKeyPair | null> => {
  const assertCurrent = captureKeyStorageLifetime()
  const [ecdhPrivateKey, ecdhPublicKey, mlkemPublicKey, storedSecret] = await getEntries<StorableValue>([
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
export const storeAK = async (
  ak: CryptoKey,
  sealed: { keyVersion: number | null; primaryKeyId: KeyId },
): Promise<void> => {
  const entries: Array<{ id: string; value: StorableValue }> = [
    { id: akId, value: ak },
    { id: akKeyVersionId, value: String(sealed.keyVersion ?? 0) },
  ]
  if (isMintableKeyId(sealed.primaryKeyId)) {
    entries.push({ id: primaryKeyIdId, value: sealed.primaryKeyId })
  }
  return putEntries(entries)
}

/** Get the account key from IndexedDB. */
export const getAK = async (): Promise<CryptoKey | null> => getValue<CryptoKey>(akId)

/**
 * The `key_version` sealed with the stored AK: the floor below which this device
 * refuses an envelope. 0 when the AK came from an unversioned envelope, null
 * when none was ever recorded.
 */
export const getAKKeyVersion = async (): Promise<number | null> => {
  const stored = await getValue<string>(akKeyVersionId)
  return stored === null ? null : Number(stored)
}

/**
 * The v1 content key this device kept from before the upgrade, or null when it
 * has none (IndexedDB wiped, or a device that never completed v1 setup).
 *
 * Read-only and deliberately never written by v2. It is the one piece of legacy
 * key material a malicious server cannot influence, which is what lets
 * `migrateToV2` absorb a CK it has not been handed (THU-877). Survival across the
 * scheme bump is an invariant with a committed test — see the `dbVersion` note at
 * the top of this file and `key-storage.test.ts`.
 */
export const getLegacyCK = async (): Promise<CryptoKey | null> => getValue<CryptoKey>(legacyCkId)

/**
 * Store one DEK as its wrapped base64 blob (NOT a CryptoKey — see `wrapDEK` for
 * the format, which binds the key_id as AAD). The SharedWorker reads wrapped
 * blobs + the AK and unwraps on demand, keeping the AK as the keyring gate.
 */
export const storeDEK = async (keyId: KeyId, wrappedBase64: string): Promise<void> =>
  putValue(dekEntryId(keyId), wrappedBase64)

/** Get one DEK's wrapped base64 blob by key_id, or null when not staged. */
export const getDEK = async (keyId: KeyId): Promise<string | null> => getValue<string>(dekEntryId(keyId))

/** Stage the full wrapped-DEK keyring in one atomic transaction (§3 pre-staging). */
export const stageWrappedDEKs = async (entries: WrappedKeyEntry[]): Promise<void> =>
  putEntries(entries.map(({ keyId, wrappedKey }) => ({ id: dekEntryId(keyId), value: wrappedKey })))

/** List every staged DEK (enumerates `thunderbolt_dek_*` entries). */
export const listDEKs = async (): Promise<WrappedKeyEntry[]> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const keysRequest = store.getAllKeys()
    keysRequest.onsuccess = () => {
      const dekIds = keysRequest.result.filter(
        (id): id is string => typeof id === 'string' && id.startsWith(dekIdPrefix),
      )
      const valueRequests = dekIds.map((id) => store.get(id))
      tx.oncomplete = () => {
        db.close()
        resolve(
          dekIds.map((id, i) => ({
            keyId: id.slice(dekIdPrefix.length),
            wrappedKey: valueRequests[i].result as string,
          })),
        )
      }
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError('Failed to list DEKs', { cause: tx.error }))
    }
  })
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
export const pruneStagedDEKs = async (keepKeyIds: KeyId[]): Promise<void> => {
  const assertCurrent = captureKeyStorageLifetime()
  const keep = new Set(keepKeyIds.map(dekEntryId))
  const staged = await listDEKs()
  const stale = staged.map(({ keyId }) => dekEntryId(keyId)).filter((id) => !keep.has(id))
  if (stale.length === 0) {
    return
  }
  const db = await openCurrentDB(assertCurrent)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    for (const id of stale) {
      store.delete(id)
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError('Failed to prune staged DEKs', { cause: tx.error }))
    }
  })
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
export const storePrimaryKeyId = async (keyId: KeyId): Promise<void> => {
  if (!isMintableKeyId(keyId)) {
    throw new StorageError(`Refusing to store a non-mintable primary key_id: '${keyId}'`)
  }
  return putValue(primaryKeyIdId, keyId)
}

/** Get the primary key_id pointer, or null when it was never set. */
export const getPrimaryKeyId = async (): Promise<KeyId | null> => getValue<string>(primaryKeyIdId)

/**
 * Persist the last encryption-metadata `key_version` this device applied — the
 * baseline for the polled AK-rotation check (plan §2.4 polling transport).
 */
export const storeKeyVersion = async (version: number): Promise<void> => putValue(keyVersionId, String(version))

/** Get the last applied `key_version`, or null when never recorded. */
export const getKeyVersion = async (): Promise<number | null> => {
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
export const storeKeyringAnchor = async (anchor: KeyringAnchor): Promise<void> => putValue(keyringAnchorId, anchor)

/** Get the local DEK `"0"` witness, or null on a device that never minted one. */
export const getKeyringAnchor = async (): Promise<KeyringAnchor | null> => getValue<KeyringAnchor>(keyringAnchorId)

// =============================================================================
// Unverified account key
// =============================================================================

/**
 * Record that the stored AK was adopted without a continuity check: recovery
 * with a phrase minted before the recovery seal, or an unlock through a legacy
 * passkey slot. Such a key may be the server's own, so the device must not
 * extend trust in it. Only `clearAllKeys` removes the marker.
 */
export const markAKUnverified = async (): Promise<void> => putValue(akUnverifiedId, 'unverified')

/** Was the stored AK adopted without a continuity check? */
export const isAKUnverified = async (): Promise<boolean> => (await getValue<string>(akUnverifiedId)) !== null

// =============================================================================
// Full wipe
// =============================================================================

/**
 * Clear all keys from IndexedDB (full data wipe / revocation). Enumerates the
 * store rather than deleting a static id list — DEK entries are dynamically
 * named (`thunderbolt_dek_{keyId}`) and would leak otherwise.
 */
export const clearAllKeys = (lock?: KeyStoreLock): Promise<void> => {
  invalidateEncryptionOperations()
  // Cleanup remains available on runtimes where encrypted-sync writers are disabled.
  return lock || !supportsKeyStoreLock() ? clearKeyStore() : withKeyStoreLock(clearKeyStore)
}

const clearKeyStore = async (): Promise<void> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    const keysRequest = store.getAllKeys()
    keysRequest.onsuccess = () => {
      for (const id of keysRequest.result) {
        store.delete(id)
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(new StorageError('Failed to clear keys', { cause: tx.error }))
    }
  })
}
