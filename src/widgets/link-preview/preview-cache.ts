/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Device-local cache of link previews, keyed by URL: thumbnails by image URL, page details by page URL.
 *
 * Both preview requests count against the per-user rate limit. Page details are also saved in the
 * message cache, which syncs, but only per message; this store lets the same link in another message,
 * and every reload, skip the request. It also remembers a failure for `unavailableForMs`, so a broken
 * image or page is not asked for again on every reload, but is tried again later.
 *
 * Nothing here is synced. Each account slot has its own database (`linkPreviewDatabaseName`), which slot
 * deletion and a local wipe remove. Each store keeps its newest `maxEntries` records, pruned on write.
 *
 * Page details are keyed by URL alone, not by app language, like the message cache.
 */

import type { LinkPreviewData } from '@/integrations/thunderbolt-pro/schemas'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'

const storedAtIndex = 'storedAt'
const dbVersion = 1
const maxEntries = 500

/** How long a failed image or page is remembered before the card asks again. */
export const unavailableForMs = 12 * 60 * 60 * 1000

/** The bytes are an `ArrayBuffer`, because WebKit's private browsing refuses to store a `Blob` in IndexedDB. */
type StoredImage = { type: string; bytes: ArrayBuffer }

type Stores = {
  images: { value: Blob; stored: StoredImage }
  pages: { value: LinkPreviewData; stored: LinkPreviewData }
}

export type PreviewStore = keyof Stores

/** The value a store hands back: a thumbnail `Blob` or the page details. */
export type PreviewValue<S extends PreviewStore> = Stores[S]['value']

type StoredRecord<S> = { url: string; storedAt: number } & ({ value: S } | { unavailable: true })

/** What the cache knows about a URL: its value, a recent failure, or nothing. */
export type CachedPreview<T> = { status: 'hit'; value: T } | { status: 'unavailable' } | null

const codecs: {
  [S in PreviewStore]: {
    encode: (value: Stores[S]['value']) => Promise<Stores[S]['stored']>
    decode: (stored: Stores[S]['stored']) => Stores[S]['value']
  }
} = {
  images: {
    encode: async (blob) => ({ type: blob.type, bytes: await blob.arrayBuffer() }),
    decode: ({ type, bytes }) => new Blob([bytes], { type }),
  },
  pages: {
    encode: async (page) => page,
    decode: (page) => page,
  },
}

const storeNames: PreviewStore[] = ['images', 'pages']

const openDB = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(linkPreviewDatabaseName(), dbVersion)
    request.onupgradeneeded = () => {
      for (const name of storeNames) {
        request.result.createObjectStore(name, { keyPath: 'url' }).createIndex(storedAtIndex, 'storedAt')
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Failed to open link preview cache', { cause: request.error }))
  })

/**
 * Read what this device knows about a URL. A failure older than `unavailableForMs` counts as unknown.
 *
 * @param store - `images` (by image URL) or `pages` (by page URL).
 * @param url - The URL the card uses.
 * @param now - Epoch millis. Tests pass a fixed clock.
 */
export const readPreviewCache = async <S extends PreviewStore>(
  store: S,
  url: string,
  now = Date.now(),
): Promise<CachedPreview<PreviewValue<S>>> => {
  const db = await openDB()
  const record = await new Promise<StoredRecord<Stores[S]['stored']> | undefined>((resolve, reject) => {
    const request = db.transaction(store, 'readonly').objectStore(store).get(url)
    request.onsuccess = () => {
      db.close()
      resolve(request.result)
    }
    request.onerror = () => {
      db.close()
      reject(new Error('Failed to read link preview cache', { cause: request.error }))
    }
  })
  if (!record) {
    return null
  }
  if ('unavailable' in record) {
    return now - record.storedAt < unavailableForMs ? { status: 'unavailable' } : null
  }
  return { status: 'hit', value: codecs[store].decode(record.value) }
}

/** Delete the oldest records past `maxEntries`, walking the `storedAt` index from oldest to newest. */
const pruneOldest = (objectStore: IDBObjectStore) => {
  const count = objectStore.count()
  count.onsuccess = () => {
    let excess = count.result - maxEntries
    if (excess <= 0) {
      return
    }
    const cursor = objectStore.index(storedAtIndex).openCursor()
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

const putRecord = async <S>(store: PreviewStore, record: StoredRecord<S>): Promise<void> => {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite')
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    // A failed request aborts the transaction, and so does a full disk, so `abort` covers every failure.
    tx.onabort = () => {
      db.close()
      reject(new Error('Failed to write link preview cache', { cause: tx.error }))
    }
    const objectStore = tx.objectStore(store)
    objectStore.put(record).onsuccess = () => pruneOldest(objectStore)
  })
}

/**
 * Save a value for a URL, replacing an earlier value or failure, and prune the oldest past the cap.
 *
 * @param store - `images` or `pages`.
 * @param url - The URL the card uses.
 * @param value - A thumbnail or the page details.
 * @param now - Epoch millis of the write. Tests pass a fixed clock.
 */
export const writePreviewValue = async <S extends PreviewStore>(
  store: S,
  url: string,
  value: PreviewValue<S>,
  now = Date.now(),
): Promise<void> => putRecord(store, { url, storedAt: now, value: await codecs[store].encode(value) })

/**
 * Remember that a URL failed, so the card does not ask again for `unavailableForMs`.
 *
 * @param store - `images` or `pages`.
 * @param url - The URL the card uses.
 * @param now - Epoch millis of the failure. Tests pass a fixed clock.
 */
export const writePreviewUnavailable = (store: PreviewStore, url: string, now = Date.now()): Promise<void> =>
  putRecord(store, { url, storedAt: now, unavailable: true })
