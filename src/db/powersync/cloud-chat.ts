/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SyncStreamSubscription } from '@powersync/web'
import { getPowerSyncInstance, usesCloudStorage } from './sync-state'

/** Sidebar actions may address an unopened chat. Hold its whole transcript until the action finishes. */
export const withChatMessages = async <T>(id: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!usesCloudStorage()) {
    return run()
  }
  const db = getPowerSyncInstance()
  if (!db) {
    throw new Error('Cloud storage requires PowerSync')
  }
  const subscription = await db.syncStream('cloud_chat', { id }).subscribe({ ttl: 1 })
  const timeout = AbortSignal.timeout(20_000)
  return withSyncedTranscript(subscription, run, signal ? AbortSignal.any([timeout, signal]) : timeout)
}

/** The caller hands off its subscription, which must outlive the last asynchronous save. */
export const withSyncedTranscript = async <T>(
  subscription: Pick<SyncStreamSubscription, 'waitForFirstSync' | 'unsubscribe'>,
  run: () => Promise<T>,
  deadline: AbortSignal,
): Promise<T> => {
  try {
    deadline.throwIfAborted()
    await subscription.waitForFirstSync(deadline)
    // The SDK resolves its status wait on abort. Never run a partial export or deletion.
    deadline.throwIfAborted()
    return await run()
  } finally {
    subscription.unsubscribe()
  }
}
