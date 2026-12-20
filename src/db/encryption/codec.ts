/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getAK, getDEK, getPrimaryKeyId } from '@/crypto'
import {
  createKeyringCodec,
  type EncryptionCodec,
  type EncryptionContext,
  type KeyRequestReason,
  type KeysSyncChannel,
  type KeysSyncMessage,
} from '@shared/sync/encryption/codec'

export type { EncryptionCodec, EncryptionContext, KeyRequestReason, KeysSyncChannel, KeysSyncMessage }

// App binding of the shared keyring codec: IndexedDB key storage plus a
// BroadcastChannel to the other contexts (tabs, SharedWorker). Works in both the
// main thread and the SharedWorker; the worker has no auth token, so it can only
// read what the main thread staged.

/** Channel name shared by every codec instance and the main-thread key responder (D2). */
export const keysSyncChannelName = 'thunderbolt-keys-sync'

/** A keys-sync channel plus the handle needed to close its underlying BroadcastChannel. */
type OwnedKeysSyncChannel = { channel: KeysSyncChannel; close: () => void }

/**
 * The single owner of `new BroadcastChannel(keysSyncChannelName)`. Everything
 * that talks on the keys-sync channel goes through here or
 * {@link postKeysSyncMessage}, so the channel name and the
 * `typeof BroadcastChannel === 'undefined'` guard (tests, exotic runtimes) are
 * stated once rather than re-derived per call site.
 */
export const createBroadcastKeysSyncChannel = (): OwnedKeysSyncChannel | null => {
  if (typeof BroadcastChannel === 'undefined') {
    return null
  }
  const broadcast = new BroadcastChannel(keysSyncChannelName)
  return {
    channel: {
      postMessage: (message) => broadcast.postMessage(message),
      onMessage: (listener) =>
        broadcast.addEventListener('message', (event: MessageEvent<KeysSyncMessage>) => listener(event.data)),
    },
    close: () => broadcast.close(),
  }
}

/**
 * Post one message and close. For fire-and-forget senders that never listen —
 * holding an open channel for a single post would leak a listener-less handle.
 */
export const postKeysSyncMessage = (message: KeysSyncMessage): void => {
  const owned = createBroadcastKeysSyncChannel()
  if (!owned) {
    return
  }
  owned.channel.postMessage(message)
  owned.close()
}

// Listens from import time.
let ownedRealChannel = createBroadcastKeysSyncChannel()

// Each call reads through the live import binding.
const core = createKeyringCodec(
  { getAK: () => getAK(), getDEK: (keyId) => getDEK(keyId), getPrimaryKeyId: () => getPrimaryKeyId() },
  ownedRealChannel?.channel ?? null,
)

export const {
  codec,
  hasStagedAK,
  invalidateKeyringCache,
  invalidateAdoptedKeyring,
  dropCachedPrimary,
  resetCodecState,
} = core

/**
 * Test seam: replace the BroadcastChannel-backed keys-sync channel so tests can
 * observe posted messages and inject incoming ones. Closes the module-load real
 * BroadcastChannel (or any previously-owned one) so importing the codec never
 * leaves a live channel open across tests.
 * @internal
 */
export const setKeysSyncChannelForTesting = (next: KeysSyncChannel | null) => {
  ownedRealChannel?.close()
  ownedRealChannel = null
  core.setKeysSyncChannelForTesting(next)
}
