/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  createKeyringCodec,
  type KeyringSource,
  type KeysSyncChannel,
  type KeysSyncMessage,
} from '../../../shared/sync/encryption/codec.ts'

/**
 * A keys-sync channel inside one process: the codec and the key-request responder share it. Messages reach every
 * listener on a microtask, the poster's own included; both ends ignore the types they do not handle.
 */
export const createInProcessKeysChannel = (): KeysSyncChannel => {
  const listeners = new Set<(message: KeysSyncMessage) => void>()
  return {
    postMessage: (message) => {
      queueMicrotask(() => {
        for (const listener of listeners) listener(message)
      })
    },
    onMessage: (listener) => {
      listeners.add(listener)
    },
  }
}

/** The process's codec over the CLI's key storage, with the channel it shares with the key-request responder. */
export const createSyncCodec = (keyring: KeyringSource) => {
  const channel = createInProcessKeysChannel()
  return { ...createKeyringCodec(keyring, channel), channel }
}

export type SyncCodec = ReturnType<typeof createSyncCodec>
