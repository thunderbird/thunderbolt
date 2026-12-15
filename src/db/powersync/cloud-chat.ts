/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
  try {
    const timeout = AbortSignal.timeout(20000)
    await subscription.waitForFirstSync(signal ? AbortSignal.any([timeout, signal]) : timeout)
    return await run()
  } finally {
    subscription.unsubscribe()
  }
}
