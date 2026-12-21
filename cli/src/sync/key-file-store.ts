/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { webcrypto } from 'node:crypto'
import type { KeyringAnchor } from '../../../shared/sync/crypto/keyring-anchor'
import type { EncryptedBytes } from '../../../shared/sync/crypto/primitives'
import type { KeyStore, KeyStoreEntry, KeyStoreLocks, KeyStoreValue } from '../../../shared/sync/keys/store'
import { readFileOrNull, removeSecureFile, withSecureFileLock, writeSecureFile } from '../lib/secure-fs.ts'

type JsonWebKey = webcrypto.JsonWebKey

const fileVersion = 1

type StoredEntry =
  | { type: 'key'; algorithm: CryptoKey['algorithm']; usages: CryptoKey['usages']; jwk: JsonWebKey }
  | { type: 'bytes'; base64: string }
  | { type: 'encrypted'; iv: string; ciphertext: string }
  | { type: 'anchor'; value: KeyringAnchor }
  | { type: 'string'; value: string }

type KeyFile = { version: number; entries: Record<string, StoredEntry> }

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const fromBase64 = (base64: string): Uint8Array => new Uint8Array(Buffer.from(base64, 'base64'))

const isAnchor = (value: EncryptedBytes | KeyringAnchor): value is KeyringAnchor => typeof value.iv === 'string'

/** A key with no private or secret part: only these come back extractable. */
const isPublicJwk = (jwk: JsonWebKey): boolean => jwk.d === undefined && jwk.k === undefined

/** Encodes one value by its runtime shape. A non-extractable key makes the JWK export throw. */
const encodeEntry = async (value: KeyStoreValue): Promise<StoredEntry> => {
  if (typeof value === 'string') return { type: 'string', value }
  if (value instanceof Uint8Array) return { type: 'bytes', base64: toBase64(value) }
  if (value instanceof CryptoKey) {
    const jwk = await crypto.subtle.exportKey('jwk', value)
    return { type: 'key', algorithm: value.algorithm, usages: value.usages, jwk }
  }
  if (isAnchor(value)) return { type: 'anchor', value }
  return { type: 'encrypted', iv: toBase64(value.iv), ciphertext: toBase64(value.ciphertext) }
}

/** Decodes one entry. Private keys and the account key are imported non-extractable. */
const decodeEntry = async (entry: StoredEntry): Promise<KeyStoreValue> => {
  switch (entry.type) {
    case 'string':
    case 'anchor':
      return entry.value
    case 'bytes':
      return fromBase64(entry.base64)
    case 'encrypted':
      return { iv: fromBase64(entry.iv), ciphertext: fromBase64(entry.ciphertext) }
    case 'key':
      return crypto.subtle.importKey('jwk', entry.jwk, entry.algorithm, isPublicJwk(entry.jwk), entry.usages)
  }
}

const readKeyFile = async (path: string): Promise<KeyFile> => {
  const raw = await readFileOrNull(path)
  if (raw === null) return { version: fileVersion, entries: {} }
  const file = parseKeyFile(raw)
  if (file.version !== fileVersion) throw new Error(`Unsupported key file version ${file.version}`)
  return file
}

/** Parses the file, without echoing any of it: a corrupt key file can hold key material. */
const parseKeyFile = (raw: string): KeyFile => {
  try {
    return JSON.parse(raw) as KeyFile
  } catch {
    throw new Error('The encryption key file is unreadable. Run /logout, then /login to start over.')
  }
}

/**
 * A key store over one JSON file (0600, directory 0700). Writes take their own file lock and land through
 * a temp file and rename, so a reader sees the whole old file or the whole new one.
 */
export const createKeyFileStore = (path: string): KeyStore => {
  const update = (change: (entries: Record<string, StoredEntry>) => Promise<void>, assertCurrent: () => void) =>
    withSecureFileLock(path, async () => {
      const file = await readKeyFile(path)
      await change(file.entries)
      assertCurrent()
      await writeSecureFile(path, JSON.stringify(file))
    })

  return {
    get: async (ids) => {
      const { entries } = await readKeyFile(path)
      return Promise.all(ids.map(async (id) => (entries[id] ? decodeEntry(entries[id]) : null)))
    },
    put: (items: KeyStoreEntry[], assertCurrent) =>
      update(async (entries) => {
        const encoded = await Promise.all(items.map(async ({ id, value }) => [id, await encodeEntry(value)] as const))
        for (const [id, entry] of encoded) entries[id] = entry
      }, assertCurrent),
    list: async (prefix) => {
      const { entries } = await readKeyFile(path)
      return Promise.all(
        Object.entries(entries)
          .filter(([id]) => id.startsWith(prefix))
          .map(async ([id, entry]) => ({ id, value: await decodeEntry(entry) })),
      )
    },
    delete: (ids, assertCurrent) =>
      update(async (entries) => {
        for (const id of ids) delete entries[id]
      }, assertCurrent),
    clear: () => withSecureFileLock(path, () => removeSecureFile(path)),
  }
}

/** The key-store lock: a PID lock file beside the key file, reclaimed when its holder process is gone. */
export const createKeyFileLocks = (path: string): KeyStoreLocks => ({
  supported: () => true,
  request: (run) => withSecureFileLock(`${path}.op`, run),
})
