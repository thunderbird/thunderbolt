/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { usesCloudStorage } from '@/db/powersync/sync-state'
import { PreviewUnavailableError } from './preview-unavailable'
import {
  type CachedPreview,
  forgetPreviewMessages,
  type PreviewStore,
  type PreviewValue,
  readPreviewCache,
  writePreviewUnavailable,
  writePreviewValue,
} from './preview-cache'

export type PreviewCacheDeps = {
  read: <S extends PreviewStore>(store: S, url: string, messageId: string) => Promise<CachedPreview<PreviewValue<S>>>
  write: <S extends PreviewStore>(store: S, url: string, messageId: string, value: PreviewValue<S>) => Promise<void>
  markUnavailable: (store: PreviewStore, url: string, messageId: string) => Promise<void>
  forget: (messageIds: string[]) => Promise<void>
}

const defaultDeps: PreviewCacheDeps = {
  read: readPreviewCache,
  write: writePreviewValue,
  markUnavailable: writePreviewUnavailable,
  forget: forgetPreviewMessages,
}

/** The cache only saves requests, so a storage failure (IndexedDB missing in some private modes) is logged, not thrown. */
const quietly = async <T>(operation: Promise<T>, fallback: T): Promise<T> => {
  try {
    return await operation
  } catch (error) {
    console.warn('Link preview cache unavailable', error)
    return fallback
  }
}

/**
 * Messages whose chat was deleted in this session. A card's request can outlive its chat (the page request
 * takes no cancellation signal), so a read or write that finishes after `forgetCachedPreviews` would put the
 * deleted message back on a record. Checking this set closes that window; a reload ends every pending request.
 */
const deletedMessageIds = new Set<string>()

/** Clear again what a cache step just listed for `messageId`, if its chat was deleted while the step ran. */
const clearIfDeleted = async (messageId: string, deps: PreviewCacheDeps): Promise<void> => {
  if (deletedMessageIds.has(messageId)) {
    await quietly(deps.forget([messageId]), undefined)
  }
}

/** Run a cache write unless `messageId` was deleted, then clear it if the deletion landed during the write. */
const remember = async (messageId: string, write: () => Promise<void>, deps: PreviewCacheDeps): Promise<void> => {
  if (deletedMessageIds.has(messageId)) {
    return
  }
  await quietly(write(), undefined)
  await clearIfDeleted(messageId, deps)
}

/**
 * Load a thumbnail or page details, from this device's cache when it knows the URL.
 * - A cached value is returned without a request.
 * - A failure remembered within the last 12 hours throws `PreviewUnavailableError` without a request.
 * - Otherwise `load` runs. Its value is cached; a `PreviewUnavailableError` from it is remembered.
 *   Any other error (a rate limit, a network error, a timeout) is not, so the next view tries again.
 * - Nothing is kept for a message whose chat was deleted while the load ran (`deletedMessageIds`).
 *
 * @param store - `images` (by image URL) or `pages` (by page URL).
 * @param url - The URL the card uses.
 * @param messageId - The message the card belongs to. The record lists it, so deleting the chat clears it.
 * @param load - The request, run only on a miss.
 * @param signal - Cancellation from the query; a card that unmounted during the cache read makes no request.
 * @param deps - Storage steps. Tests pass stubs.
 */
export const loadCachedPreview = async <S extends PreviewStore>(
  store: S,
  url: string,
  messageId: string,
  load: () => Promise<PreviewValue<S>>,
  signal?: AbortSignal,
  deps: PreviewCacheDeps = defaultDeps,
): Promise<PreviewValue<S>> => {
  // A request may settle after sign-out has detached the in-memory database.
  if (usesCloudStorage()) {
    signal?.throwIfAborted()
    return load()
  }
  const cached = await quietly(deps.read(store, url, messageId), null)
  await clearIfDeleted(messageId, deps)
  if (cached?.status === 'hit') {
    return cached.value
  }
  if (cached?.status === 'unavailable') {
    throw new PreviewUnavailableError()
  }
  signal?.throwIfAborted()
  try {
    const value = await load()
    await remember(messageId, () => deps.write(store, url, messageId, value), deps)
    return value
  } catch (error) {
    if (error instanceof PreviewUnavailableError) {
      await remember(messageId, () => deps.markUnavailable(store, url, messageId), deps)
    }
    throw error
  }
}

/**
 * Clear what this device cached for messages a chat deletion just scrubbed (see `forgetPreviewMessages`),
 * and keep a card still loading for one of them from caching its result.
 * Like every cache step, a storage failure is logged rather than thrown, so it never fails the deletion.
 *
 * @param messageIds - The deleted messages, as the chat deletion returns them.
 * @param deps - Storage steps. Tests pass stubs.
 */
export const forgetCachedPreviews = (
  messageIds: string[],
  deps: Pick<PreviewCacheDeps, 'forget'> = defaultDeps,
): Promise<void> => {
  for (const messageId of messageIds) {
    deletedMessageIds.add(messageId)
  }
  return quietly(deps.forget(messageIds), undefined)
}
