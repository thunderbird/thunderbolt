/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
}

const defaultDeps: PreviewCacheDeps = {
  read: readPreviewCache,
  write: writePreviewValue,
  markUnavailable: writePreviewUnavailable,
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
 * Load a thumbnail or page details, from this device's cache when it knows the URL.
 * - A cached value is returned without a request.
 * - A failure remembered within the last 12 hours throws `PreviewUnavailableError` without a request.
 * - Otherwise `load` runs. Its value is cached; a `PreviewUnavailableError` from it is remembered.
 *   Any other error (a rate limit, a network error, a timeout) is not, so the next view tries again.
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
  const cached = await quietly(deps.read(store, url, messageId), null)
  if (cached?.status === 'hit') {
    return cached.value
  }
  if (cached?.status === 'unavailable') {
    throw new PreviewUnavailableError()
  }
  signal?.throwIfAborted()
  try {
    const value = await load()
    await quietly(deps.write(store, url, messageId, value), undefined)
    return value
  } catch (error) {
    if (error instanceof PreviewUnavailableError) {
      await quietly(deps.markUnavailable(store, url, messageId), undefined)
    }
    throw error
  }
}

/**
 * Clear what this device cached for messages a chat deletion just scrubbed (see `forgetPreviewMessages`).
 * Like every cache step, a storage failure is logged rather than thrown, so it never fails the deletion.
 *
 * @param messageIds - The deleted messages, as the chat deletion returns them.
 */
export const forgetCachedPreviews = (messageIds: string[]): Promise<void> =>
  quietly(forgetPreviewMessages(messageIds), undefined)
