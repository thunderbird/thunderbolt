/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureKeyStorageLifetime } from '../../../shared/sync/keys/lifetime.ts'
import { createDeviceKeys } from './device-keys.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tb-device-keys-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('createDeviceKeys approval', () => {
  it('registers one key pair when two first-time runs start together', async () => {
    const path = join(dir, 'e2ee-keys.json')
    const registered: string[] = []
    const approve = () =>
      createDeviceKeys(path).createApproval<null>({
        api: {
          registerDevice: async (_client, body) => {
            registered.push(body.publicKey)
            return { trusted: false } as never
          },
          fetchMyEnvelope: async () => ({}) as never,
          fetchWrappedKeys: async () => ({}) as never,
          fetchEncryptionMetadata: async () => ({}) as never,
        },
        identity: { userId: () => 'user', deviceId: () => 'cli-1', deviceName: () => 'cli' },
        capture: captureKeyStorageLifetime,
        codec: { dropCachedPrimary: () => {}, invalidateAdoptedKeyring: () => {}, invalidateKeyringCache: () => {} },
        onRefusal: () => {},
      })

    await Promise.all([approve().registerThisDevice(null), approve().registerThisDevice(null)])

    expect(registered).toHaveLength(2)
    expect(registered[0]).toBe(registered[1]!)
  })
})
