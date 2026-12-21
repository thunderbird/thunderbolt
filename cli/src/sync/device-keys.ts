/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { openBindNonce } from '../../../shared/sync/crypto/device-bind'
import { createKeyStorage } from '../../../shared/sync/keys/key-storage'
import { createNewDeviceApproval, type NewDeviceApprovalDeps } from '../../../shared/sync/keys/new-device'
import { keyStorePath } from '../paths.ts'
import { fetchBindChallenge, type BackendClient } from './encryption-client.ts'
import { createKeyFileLocks, createKeyFileStore } from './key-file-store.ts'

/** The CLI's key storage over its key file, the approval core bound to it, and the wipe. */
export const createDeviceKeys = (path: string = keyStorePath()) => {
  const locks = createKeyFileLocks(path)
  const keys = createKeyStorage(createKeyFileStore(path), locks)

  /** Keys are created extractable so the file store can write them as JWK, then read back non-extractable. */
  const createApproval = <Client>(deps: Omit<NewDeviceApprovalDeps<Client>, 'keys' | 'extractableKeys'>) => {
    const approval = createNewDeviceApproval({ ...deps, keys, extractableKeys: true })
    return {
      ...approval,
      // Two first-time runs must not each create a pair: create under the lock, then register the one pair.
      registerThisDevice: async (http: Client) => {
        await locks.request(approval.getOrCreateKeyPair)
        return approval.registerThisDevice(http)
      },
    }
  }

  /** Removes every stored key. */
  const forgetDeviceKeys = (): Promise<void> => keys.clearAllKeys()

  /**
   * Opens the server's bind challenge with the stored private key, proving this install holds the row's keys.
   * Null when there is no key pair or it cannot open the nonce. Network and HTTP errors propagate.
   */
  const answerBindChallenge = async (http: BackendClient): Promise<string | null> => {
    const pair = await keys.getKeyPair()
    if (pair === null) return null
    const { sealed } = await fetchBindChallenge(http)
    return openBindNonce(pair.ecdhPrivateKey, sealed).catch(() => null)
  }

  return { keys, createApproval, forgetDeviceKeys, answerBindChallenge }
}
