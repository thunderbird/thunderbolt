/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { StorageError } from '@shared/sync/crypto/errors'
import { createKeyStorage } from '@shared/sync/keys/key-storage'
import type { KeyStore, KeyStoreEntry, KeyStoreValue } from '@shared/sync/keys/store'

import { webLocks } from './key-store-lock'

export type { StoredKeyPair } from '@shared/sync/keys/key-storage'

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

// IndexedDB backend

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

const storageError = (single: string, plural: string, ids: string[], cause: unknown): StorageError =>
  new StorageError(ids.length === 1 ? `${single}: ${ids[0]}` : plural, { cause })

const indexedDbStore: KeyStore = {
  get: async (ids) => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly')
      const store = tx.objectStore(storeName)
      const requests = ids.map((id) => store.get(id))
      // A single read settles on its request, not the transaction: callers and UI tests depend on it settling before
      // the tx completes. A batch settles with the transaction.
      if (requests.length === 1) {
        const [request] = requests
        request.onsuccess = () => {
          db.close()
          resolve([(request.result as KeyStoreValue) ?? null])
        }
        request.onerror = () => {
          db.close()
          reject(storageError('Failed to get key', 'Failed to get keys', ids, request.error))
        }
        return
      }
      tx.oncomplete = () => {
        db.close()
        resolve(requests.map((r) => (r.result as KeyStoreValue) ?? null))
      }
      tx.onerror = () => {
        db.close()
        reject(storageError('Failed to get key', 'Failed to get keys', ids, tx.error))
      }
    })
  },

  put: async (entries, assertCurrent) => {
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
        reject(
          storageError(
            'Failed to store key',
            'Failed to store keys',
            entries.map(({ id }) => id),
            tx.error,
          ),
        )
      }
    })
  },

  list: async (prefix) => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly')
      const store = tx.objectStore(storeName)
      const keysRequest = store.getAllKeys()
      keysRequest.onsuccess = () => {
        const ids = keysRequest.result.filter((id): id is string => typeof id === 'string' && id.startsWith(prefix))
        const valueRequests = ids.map((id) => store.get(id))
        tx.oncomplete = () => {
          db.close()
          resolve(ids.map((id, i): KeyStoreEntry => ({ id, value: valueRequests[i].result as KeyStoreValue })))
        }
      }
      tx.onerror = () => {
        db.close()
        reject(new StorageError('Failed to list keys', { cause: tx.error }))
      }
    })
  },

  delete: async (ids, assertCurrent) => {
    const db = await openCurrentDB(assertCurrent)
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite')
      const store = tx.objectStore(storeName)
      for (const id of ids) {
        store.delete(id)
      }
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(new StorageError('Failed to delete keys', { cause: tx.error }))
      }
    })
  },

  clear: async () => {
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
  },
}

export const {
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
} = createKeyStorage(indexedDbStore, webLocks)
