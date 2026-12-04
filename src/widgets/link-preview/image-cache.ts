/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Device-local cache of link preview thumbnails, keyed by image URL.
 *
 * Preview metadata is saved in the message cache once, but the thumbnail bytes are not, so without this
 * every reload and every reopened chat downloaded each image again, through the same per-user rate
 * limit as the page fetch. The thumbnails stay on this device and are never synced. Each account slot
 * has its own database (`previewImageDatabaseName`), which slot deletion and a local wipe remove.
 *
 * The store keeps the newest `maxEntries` thumbnails; older ones are pruned on write.
 */

import { previewImageDatabaseName } from '@/lib/local-data-owner'

const storeName = 'thumbnails'
const storedAtIndex = 'storedAt'
const dbVersion = 1
const maxEntries = 500

/** The bytes are an `ArrayBuffer`, because WebKit's private browsing refuses to store a `Blob` in IndexedDB. */
type ThumbnailRecord = {
  url: string
  type: string
  bytes: ArrayBuffer
  /** Epoch millis of the write; pruning drops the oldest. */
  storedAt: number
}

const openDB = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(previewImageDatabaseName(), dbVersion)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: 'url' })
      store.createIndex(storedAtIndex, 'storedAt')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Failed to open preview image cache', { cause: request.error }))
  })

/**
 * Read a cached thumbnail.
 *
 * @param url - The public image URL the card shows.
 * @returns The thumbnail, or null when this device has not cached it.
 */
export const getCachedPreviewImage = async (url: string): Promise<Blob | null> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(url)
    request.onsuccess = () => {
      db.close()
      const record = request.result as ThumbnailRecord | undefined
      resolve(record ? new Blob([record.bytes], { type: record.type }) : null)
    }
    request.onerror = () => {
      db.close()
      reject(new Error('Failed to read preview image cache', { cause: request.error }))
    }
  })
}

/** Delete the oldest records past `maxEntries`, walking the `storedAt` index from oldest to newest. */
const pruneOldest = (store: IDBObjectStore) => {
  const count = store.count()
  count.onsuccess = () => {
    let excess = count.result - maxEntries
    if (excess <= 0) {
      return
    }
    const cursor = store.index(storedAtIndex).openCursor()
    cursor.onsuccess = () => {
      const current = cursor.result
      if (!current || excess <= 0) {
        return
      }
      current.delete()
      excess--
      current.continue()
    }
  }
}

/**
 * Save a thumbnail, replacing any earlier one for the URL, and prune the oldest past the cap.
 *
 * @param url - The public image URL the card shows.
 * @param blob - The thumbnail bytes.
 * @param now - Epoch millis of the write. Tests pass a fixed clock.
 */
export const putCachedPreviewImage = async (url: string, blob: Blob, now = Date.now()): Promise<void> => {
  const record: ThumbnailRecord = { url, type: blob.type, bytes: await blob.arrayBuffer(), storedAt: now }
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
      reject(new Error('Failed to write preview image cache', { cause: tx.error }))
    }
    const store = tx.objectStore(storeName)
    store.put(record).onsuccess = () => pruneOldest(store)
  })
}
