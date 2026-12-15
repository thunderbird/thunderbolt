/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Local-only storage for uploaded chat attachments (e.g. PDFs).
 *
 * Local-first keeps blobs in IndexedDB. Cloud storage keeps them in RAM.
 * The bytes are NEVER written to a message
 * part or synced to the backend — message parts carry only a `localFileId`
 * reference (see the `data-attachment` part). This keeps file bytes off our
 * infrastructure: the local copy here powers the inline chip + viewer, while
 * sending to an agent hydrates the bytes on demand at request time.
 *
 * Mirrors the IndexedDB pattern in `src/crypto/key-storage.ts`.
 *
 * Each slot has its own attachment database next to its database file
 * (`attachmentDatabaseName`), so an account never reads another account's files.
 */

import { getCurrentDatabase } from '@/db/database'
import { usesCloudStorage } from '@/db/powersync/sync-state'
import { attachmentDatabaseName } from './local-data-owner'
import { promptFileName } from './safe-file-name'

const storeName = 'attachments'
const dbVersion = 2

/** Index on `[id, size]`, so a file's size can be looked up by id without loading its bytes. */
const sizeIndexName = 'idSize'

/** A locally-stored attachment: metadata plus the raw bytes. */
export type StoredFile = {
  /** Local id (UUID) — the only thing persisted in the message part. */
  id: string
  filename: string
  mimeType: string
  /** Size in bytes. */
  size: number
  /** Epoch millis the file was stored. Passed in (Date.now is not deterministic). */
  createdAt: number
  blob: Blob
}

// Attachments have never synced. A cloud tab keeps them only for this database lifetime.
const tabFiles = new WeakMap<object, Map<string, StoredFile>>()

/** Keep the memory store scoped to the open account, even across in-page resets. */
const memoryFiles = () => {
  const owner = getCurrentDatabase()
  if (!owner || !usesCloudStorage()) {
    return null
  }
  const existing = tabFiles.get(owner.database)
  if (existing) {
    return existing
  }
  const files = new Map<string, StoredFile>()
  tabFiles.set(owner.database, files)
  return files
}

const openDB = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(attachmentDatabaseName(), dbVersion)
    request.onupgradeneeded = () => {
      const db = request.result
      // `transaction` is the version-change transaction, the only way to reach a store that already exists.
      const store = db.objectStoreNames.contains(storeName)
        ? request.transaction!.objectStore(storeName)
        : db.createObjectStore(storeName, { keyPath: 'id' })
      if (!store.indexNames.contains(sizeIndexName)) {
        store.createIndex(sizeIndexName, ['id', 'size'])
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Failed to open attachment store', { cause: request.error }))
  })

/**
 * What the store holds. The bytes are an `ArrayBuffer`, because WebKit's private browsing refuses to store a `Blob`
 * in IndexedDB. Records written before that hold a `blob`, and are still read.
 */
type StoredRecord = Omit<StoredFile, 'blob'> & ({ bytes: ArrayBuffer } | { blob: Blob })

/** The record as callers see it, with its bytes as a `Blob` of the file's type. */
const toStoredFile = (record: StoredRecord): StoredFile => {
  if ('blob' in record) {
    return record
  }
  const { bytes, ...file } = record
  return { ...file, blob: new Blob([bytes], { type: file.mimeType }) }
}

/**
 * Persist attachments locally, as copies of the bytes, in one transaction: all of them are stored or none.
 *
 * A `File` from an `<input>` or a drop is a reference to a path, and IndexedDB stores it as one. Editing or moving the
 * source afterwards would make every later read throw `NotReadableError`, which breaks the whole conversation because
 * each send re-reads the history's attachments. Storing an `ArrayBuffer` copies the bytes here, once.
 */
export const putAttachments = async (files: StoredFile[]): Promise<void> => {
  const memory = memoryFiles()
  const detached: StoredRecord[] = await Promise.all(
    files.map(async ({ blob, ...file }) => ({ ...file, bytes: await blob.arrayBuffer() })),
  )
  if (memory) {
    for (const file of detached) {
      memory.set(file.id, toStoredFile(file))
    }
    return
  }
  const names = files.map(({ filename }) => promptFileName(filename)).join(', ')
  const storeError = (cause: unknown) =>
    new Error(`Could not save ${names} in this browser's local storage, so it cannot be downloaded or attached.`, {
      cause,
    })
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    // A failed request aborts the transaction, and so does a full disk, so `abort` covers every failure.
    tx.onabort = () => {
      db.close()
      reject(storeError(tx.error))
    }
    const store = tx.objectStore(storeName)
    try {
      detached.forEach((file) => store.put(file))
    } catch (error) {
      // A `put` that throws (e.g. a record missing its key) does not abort the transaction, so earlier puts would commit.
      tx.abort()
      reject(storeError(error))
    }
  })
}

/** Persist an uploaded attachment locally, as a copy of the bytes. */
export const putAttachment = (file: StoredFile): Promise<void> => putAttachments([file])

/** Read a locally-stored attachment, or `null` if it isn't on this device. */
export const getAttachment = async (id: string): Promise<StoredFile | null> => {
  const memory = memoryFiles()
  if (memory) {
    return memory.get(id) ?? null
  }
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).get(id)
    request.onsuccess = () => {
      db.close()
      const record = request.result as StoredRecord | undefined
      resolve(record ? toStoredFile(record) : null)
    }
    request.onerror = () => {
      db.close()
      reject(new Error(`Failed to read attachment: ${id}`, { cause: request.error }))
    }
  })
}

/** Whether an attachment is on this device, without reading its bytes. */
export const hasAttachment = async (id: string): Promise<boolean> => {
  const memory = memoryFiles()
  if (memory) {
    return memory.has(id)
  }
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).getKey(id)
    request.onsuccess = () => {
      db.close()
      resolve(request.result !== undefined)
    }
    request.onerror = () => {
      db.close()
      reject(new Error(`Failed to look up attachment: ${id}`, { cause: request.error }))
    }
  })
}

/** Which of `ids` are on this device, in one read-only transaction that never loads the bytes. */
export const storedAttachmentIds = async (ids: readonly string[]): Promise<Set<string>> => {
  const memory = memoryFiles()
  if (memory) {
    return new Set(ids.filter((id) => memory.has(id)))
  }
  if (ids.length === 0) {
    return new Set()
  }
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const found = new Set<string>()
    ids.forEach((id) => {
      const request = store.getKey(id)
      request.onsuccess = () => {
        if (request.result !== undefined) {
          found.add(id)
        }
      }
    })
    tx.oncomplete = () => {
      db.close()
      resolve(found)
    }
    tx.onabort = () => {
      db.close()
      reject(new Error('Failed to look up attachments', { cause: tx.error }))
    }
  })
}

/**
 * The sizes in bytes of those of `ids` that are on this device. A keys-only cursor over the `[id, size]` index jumps
 * from one wanted id to the next, so no bytes are loaded and files that weren't asked for are skipped.
 */
export const attachmentSizes = async (ids: ReadonlySet<string>): Promise<Map<string, number>> => {
  const memory = memoryFiles()
  if (memory) {
    const sizes = new Map<string, number>()
    for (const id of ids) {
      const file = memory.get(id)
      if (file) {
        sizes.set(id, file.size)
      }
    }
    return sizes
  }
  if (ids.size === 0) {
    return new Map()
  }
  const wanted = [...ids].sort((a, b) => indexedDB.cmp(a, b))
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const sizes = new Map<string, number>()
    const request = tx
      .objectStore(storeName)
      .index(sizeIndexName)
      .openKeyCursor(IDBKeyRange.lowerBound([wanted[0]]))
    const next = { index: 0 }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        return
      }
      const [id, size] = cursor.key as [string, number]
      while (next.index < wanted.length && indexedDB.cmp(wanted[next.index], id) < 0) {
        next.index += 1
      }
      if (wanted[next.index] === id) {
        sizes.set(id, size)
        next.index += 1
      }
      if (next.index < wanted.length) {
        cursor.continue([wanted[next.index]])
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve(sizes)
    }
    tx.onabort = () => {
      db.close()
      reject(new Error('Failed to read attachment sizes', { cause: tx.error }))
    }
  })
}

/** Delete a locally-stored attachment. */
export const deleteAttachment = async (id: string): Promise<void> => {
  const memory = memoryFiles()
  if (memory) {
    memory.delete(id)
    return
  }
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).delete(id)
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(new Error(`Failed to delete attachment: ${id}`, { cause: tx.error }))
    }
  })
}
