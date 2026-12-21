/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getKeyVersion } from '@/crypto'
import {
  createKeyRequestResponder as createSharedKeyRequestResponder,
  type KeyRequestResponder,
  type KeyRequestResponderDeps as SharedKeyRequestResponderDeps,
} from '@shared/sync/keys/key-request-responder'
import { needsSyncSetupWizard } from './config'
import { createBroadcastKeysSyncChannel, type KeysSyncChannel } from './codec'

export type { KeyRequestResponder }

export type KeyRequestResponderDeps = Omit<SharedKeyRequestResponderDeps, 'getKeyVersion' | 'isReady' | 'channel'> & {
  /**
   * Keys-sync channel seam (tests). `undefined` → own a real BroadcastChannel;
   * `null` → inert (no BroadcastChannel support in this environment).
   */
  channel?: KeysSyncChannel | null
}

/**
 * Create (and immediately start) the app's key-request responder: the shared
 * responder bound to IndexedDB's key_version, the setup-wizard state and a
 * BroadcastChannel. Prefer `startKeyRequestResponder` in app code — this
 * factory exists so tests can inject fakes and run isolated instances.
 */
export const createKeyRequestResponder = (deps: KeyRequestResponderDeps): KeyRequestResponder => {
  const owned = deps.channel === undefined ? createBroadcastKeysSyncChannel() : null
  const responder = createSharedKeyRequestResponder({
    ...deps,
    getKeyVersion,
    isReady: async () => !(await needsSyncSetupWizard()),
    channel: deps.channel === undefined ? (owned?.channel ?? null) : deps.channel,
  })
  return {
    ...responder,
    stop: () => {
      responder.stop()
      owned?.close()
    },
  }
}

let activeResponder: KeyRequestResponder | null = null

/**
 * Start the singleton main-thread key-request responder — called once per tab
 * from app initialization (after the authenticated HttpClient exists).
 * Idempotent across init retries: a repeat call stops the previous instance and
 * starts a fresh one with the new dependencies.
 */
export const startKeyRequestResponder = (deps: KeyRequestResponderDeps): KeyRequestResponder => {
  activeResponder?.stop()
  activeResponder = createKeyRequestResponder(deps)
  return activeResponder
}
