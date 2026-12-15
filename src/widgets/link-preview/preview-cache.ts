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
 * Every record lists the messages that read or wrote it. Deleting a chat removes its messages from those
 * lists (`forgetPreviewMessages`) and deletes a record no remaining message lists, the way chat deletion
 * scrubs the message rows, so a deleted chat's links and thumbnails do not stay on the device.
 *
 * Page details are keyed by URL alone, not by app language, like the message cache.
 */

import type { LinkPreviewData } from '@/integrations/thunderbolt-pro/schemas'
import { usesCloudStorage } from '@/db/powersync/sync-state'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'

const storedAtIndex = 'storedAt'
const messageIdsIndex = 'messageIds'
const dbVersion = 2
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

type StoredEntry<T> = { value: T } | { unavailable: true }

type StoredRecord<T> = { url: string; storedAt: number; messageIds: string[] } & StoredEntry<T>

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
      const db = request.result
      for (const name of storeNames) {
        // Version 1 records name no messages, so chat deletion could not find them. They only saved
        // requests, so the stores start over.
        if (db.objectStoreNames.contains(name)) {
          db.deleteObjectStore(name)
        }
        const objectStore = db.createObjectStore(name, { keyPath: 'url' })
        objectStore.createIndex(storedAtIndex, 'storedAt')
        objectStore.createIndex(messageIdsIndex, 'messageIds', { multiEntry: true })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Failed to open link preview cache', { cause: request.error }))
  })

/**
 * Run `work` in one readwrite transaction, resolving once it commits.
 * A failed request aborts the transaction, and so does a full disk, so `abort` covers every failure.
 */
const inTransaction = async (
  stores: PreviewStore[],
  work: (tx: IDBTransaction) => void,
  failure: string,
): Promise<void> => {
  if (usesCloudStorage()) {
    return
  }
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite')
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onabort = () => {
      db.close()
      reject(new Error(failure, { cause: tx.error }))
    }
    work(tx)
  })
}

/** `messageIds` with `messageId` added once. */
const withMessage = (messageIds: string[], messageId: string): string[] =>
  messageIds.includes(messageId) ? messageIds : [...messageIds, messageId]

/**
 * Read what this device knows about a URL, and record that `messageId` shows it.
 * A failure older than `unavailableForMs` counts as unknown.
 *
 * @param store - `images` (by image URL) or `pages` (by page URL).
 * @param url - The URL the card uses.
 * @param messageId - The message the card belongs to, so deleting its chat can clear the record.
 * @param now - Epoch millis. Tests pass a fixed clock.
 */
export const readPreviewCache = async <S extends PreviewStore>(
  store: S,
  url: string,
  messageId: string,
  now = Date.now(),
): Promise<CachedPreview<PreviewValue<S>>> => {
  const found: { record?: StoredRecord<Stores[S]['stored']> } = {}
  await inTransaction(
    [store],
    (tx) => {
      const objectStore = tx.objectStore(store)
      const request = objectStore.get(url)
      request.onsuccess = () => {
        const record: StoredRecord<Stores[S]['stored']> | undefined = request.result
        found.record = record
        if (record && !record.messageIds.includes(messageId)) {
          objectStore.put({ ...record, messageIds: withMessage(record.messageIds, messageId) })
        }
      }
    },
    'Failed to read link preview cache',
  )
  const { record } = found
  if (!record) {
    return null
  }
  if ('unavailable' in record) {
    return now - record.storedAt < unavailableForMs ? { status: 'unavailable' } : null
  }
  return { status: 'hit', value: codecs[store].decode(record.value) }
}

/** Delete the oldest records past `maxEntries`: the first `excess` keys of the `storedAt` index. */
const pruneOldest = (objectStore: IDBObjectStore) => {
  const count = objectStore.count()
  count.onsuccess = () => {
    const excess = count.result - maxEntries
    if (excess <= 0) {
      return
    }
    const oldest = objectStore.index(storedAtIndex).getAllKeys(null, excess)
    oldest.onsuccess = () => {
      for (const key of oldest.result) {
        objectStore.delete(key)
      }
    }
  }
}

/** Store `entry` for `url`, keeping the messages an earlier record listed, and prune the oldest past the cap. */
const putRecord = <T>(store: PreviewStore, url: string, messageId: string, entry: StoredEntry<T>, now: number) =>
  inTransaction(
    [store],
    (tx) => {
      const objectStore = tx.objectStore(store)
      const existing = objectStore.get(url)
      existing.onsuccess = () => {
        const earlier: StoredRecord<T> | undefined = existing.result
        const record: StoredRecord<T> = {
          url,
          storedAt: now,
          messageIds: withMessage(earlier?.messageIds ?? [], messageId),
          ...entry,
        }
        objectStore.put(record).onsuccess = () => pruneOldest(objectStore)
      }
    },
    'Failed to write link preview cache',
  )

/**
 * Save a value for a URL, replacing an earlier value or failure, and prune the oldest past the cap.
 *
 * @param store - `images` or `pages`.
 * @param url - The URL the card uses.
 * @param messageId - The message the card belongs to.
 * @param value - A thumbnail or the page details.
 * @param now - Epoch millis of the write. Tests pass a fixed clock.
 */
export const writePreviewValue = async <S extends PreviewStore>(
  store: S,
  url: string,
  messageId: string,
  value: PreviewValue<S>,
  now = Date.now(),
): Promise<void> => putRecord(store, url, messageId, { value: await codecs[store].encode(value) }, now)

/**
 * Remember that a URL failed, so the card does not ask again for `unavailableForMs`.
 *
 * @param store - `images` or `pages`.
 * @param url - The URL the card uses.
 * @param messageId - The message the card belongs to.
 * @param now - Epoch millis of the failure. Tests pass a fixed clock.
 */
export const writePreviewUnavailable = (
  store: PreviewStore,
  url: string,
  messageId: string,
  now = Date.now(),
): Promise<void> => putRecord(store, url, messageId, { unavailable: true }, now)

/**
 * Remove deleted messages from every record that lists them, and delete a record no other message lists.
 * A record listing several of them is read once per id; each read leaves the same result, so that is harmless.
 *
 * @param messageIds - The messages a chat deletion just scrubbed.
 */
export const forgetPreviewMessages = (messageIds: string[]): Promise<void> => {
  const forgotten = new Set(messageIds)
  return inTransaction(
    storeNames,
    (tx) => {
      for (const name of storeNames) {
        const objectStore = tx.objectStore(name)
        for (const messageId of forgotten) {
          const listing = objectStore.index(messageIdsIndex).getAll(messageId)
          listing.onsuccess = () => {
            const records: StoredRecord<unknown>[] = listing.result
            for (const record of records) {
              const remaining = record.messageIds.filter((id) => !forgotten.has(id))
              if (remaining.length === 0) {
                objectStore.delete(record.url)
              } else {
                objectStore.put({ ...record, messageIds: remaining })
              }
            }
          }
        }
      }
    },
    'Failed to clear link preview cache',
  )
}
