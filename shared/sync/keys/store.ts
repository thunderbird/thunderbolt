/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { KeyringAnchor } from '../crypto/keyring-anchor'
import type { EncryptedBytes } from '../crypto/primitives'

/** What a key store holds: a key, raw or encrypted bytes, a keyring anchor or a string. */
export type KeyStoreValue = CryptoKey | Uint8Array | EncryptedBytes | KeyringAnchor | string

export type KeyStoreEntry = { id: string; value: KeyStoreValue }

/**
 * Durable storage for key material, one batch call per transaction. A backend keeps a CryptoKey as
 * the platform allows. `put` and `delete` are all-or-nothing and call `assertCurrent` after the
 * backend's last await, so a wipe that began meanwhile cancels the write before it lands.
 */
export type KeyStore = {
  /** One value per id, in order; null when absent. */
  get(ids: string[]): Promise<Array<KeyStoreValue | null>>
  put(entries: KeyStoreEntry[], assertCurrent: () => void): Promise<void>
  /** Every entry whose id starts with `prefix`, read in one transaction. */
  list(prefix: string): Promise<KeyStoreEntry[]>
  delete(ids: string[], assertCurrent: () => void): Promise<void>
  /** Remove every entry. */
  clear(): Promise<void>
}

/** An exclusive lock shared by every context that writes the same key store. */
export type KeyStoreLocks = {
  supported(): boolean
  /** Run `run` while holding the lock. */
  request<Result>(run: () => Promise<Result>): Promise<Result>
}

const heldKeyStoreLock = Symbol('held-key-store-lock')

/** Proof that the caller holds the key-store lock. */
export type KeyStoreLock = typeof heldKeyStoreLock

/** Hold the key-store lock until the operation and every durable write finish. */
export const withKeyStoreLock = <Result>(
  locks: KeyStoreLocks,
  operation: (lock: KeyStoreLock) => Promise<Result>,
): Promise<Result> => locks.request(() => operation(heldKeyStoreLock))
