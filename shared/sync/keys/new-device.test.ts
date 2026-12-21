/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, spyOn } from 'bun:test'
import { generateAK, wrapAK } from '../crypto/primitives'
import type { StoredKeyPair } from './key-storage'
import { createNewDeviceApproval, type NewDeviceApprovalDeps } from './new-device'

type FakeClient = Record<string, never>

const makeCore = (extractableKeys?: boolean) => {
  let stored: StoredKeyPair | null = null
  const keys = {
    getKeyPair: async () => stored,
    storeKeyPair: async (
      ecdhPrivateKey: CryptoKey,
      ecdhPublicKey: CryptoKey,
      mlkemPublicKey: Uint8Array,
      mlkemSecretKey: Uint8Array,
    ) => {
      stored = { ecdhPrivateKey, ecdhPublicKey, mlkemPublicKey, mlkemSecretKey }
    },
    getAK: async () => null,
  } as unknown as NewDeviceApprovalDeps<FakeClient>['keys']
  return createNewDeviceApproval<FakeClient>({
    keys,
    api: {
      registerDevice: async () => ({}) as never,
      fetchMyEnvelope: async () => ({}) as never,
      fetchWrappedKeys: async () => ({}) as never,
      fetchEncryptionMetadata: async () => ({ canary_iv: null, canary_ctext: null }) as never,
    },
    identity: { userId: () => 'user', deviceId: () => 'device', deviceName: () => 'name' },
    capture: () => () => {},
    codec: { dropCachedPrimary: () => {}, invalidateAdoptedKeyring: () => {}, invalidateKeyringCache: () => {} },
    onRefusal: () => {},
    extractableKeys,
  })
}

/** Opens an envelope and reports the extractable flag the account key was imported with. */
const openedAkExtractable = async (extractableKeys?: boolean) => {
  const core = makeCore(extractableKeys)
  const pair = await core.getOrCreateKeyPair()
  const wrapped = await wrapAK(await generateAK(true), pair.ecdhPublicKey, pair.mlkemPublicKey, '0', 1)
  const spy = spyOn(crypto.subtle, 'importKey')
  try {
    // Fails at the recipient check right after the AK is opened; the import is what is under test.
    await core.receiveEnvelope({}, { wrappedCK: wrapped, attestation: null } as never, () => {}).catch(() => {})
    return spy.mock.calls.find(([, , algorithm]) => (algorithm as { name: string }).name === 'AES-GCM')?.[3]
  } finally {
    spy.mockRestore()
  }
}

describe('createNewDeviceApproval extractableKeys', () => {
  it('creates a non-extractable private key by default', async () => {
    const pair = await makeCore().getOrCreateKeyPair()
    expect(pair.ecdhPrivateKey.extractable).toBe(false)
  })

  it('creates an extractable private key when asked', async () => {
    const pair = await makeCore(true).getOrCreateKeyPair()
    expect(pair.ecdhPrivateKey.extractable).toBe(true)
  })

  it('opens the approved account key non-extractable by default', async () => {
    expect(await openedAkExtractable()).toBe(false)
  })

  it('opens the approved account key extractable when asked', async () => {
    expect(await openedAkExtractable(true)).toBe(true)
  })
})
