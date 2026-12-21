/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { generateAK, mintDEK } from '../../../shared/sync/crypto/primitives.ts'
import type { KeysSyncMessage } from '../../../shared/sync/encryption/codec.ts'
import { createKeyRequestResponder } from '../../../shared/sync/keys/key-request-responder.ts'
import { createInProcessKeysChannel, createSyncCodec } from './codec.ts'

/** Lets queued microtasks and the awaits they start settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('createInProcessKeysChannel', () => {
  it('delivers a posted message to every listener, after the post returns', async () => {
    const channel = createInProcessKeysChannel()
    const first: KeysSyncMessage[] = []
    const second: KeysSyncMessage[] = []
    channel.onMessage((message) => first.push(message))
    channel.onMessage((message) => second.push(message))

    channel.postMessage({ type: 'ak-refreshed' })
    expect(first).toEqual([])
    await settle()

    expect(first).toEqual([{ type: 'ak-refreshed' }])
    expect(second).toEqual([{ type: 'ak-refreshed' }])
  })
})

describe('createSyncCodec', () => {
  it('answers a codec key-request through the responder and decodes once the key is staged', async () => {
    const ak = await generateAK(true)
    const { wrappedKey } = await mintDEK(ak, '0')
    const context = { table: 'chat_messages', column: 'content', rowId: 'm1' }
    const encoded = await createSyncCodec({
      getAK: async () => ak,
      getDEK: async () => wrappedKey,
      getPrimaryKeyId: async () => '0',
    }).codec.encode('hello', context)

    const staged = new Map<string, string>()
    const syncCodec = createSyncCodec({
      getAK: async () => ak,
      getDEK: async (keyId) => staged.get(keyId) ?? null,
      getPrimaryKeyId: async () => '0',
    })
    const stagedRequests: string[] = []
    const responder = createKeyRequestResponder({
      stageKeyring: async () => {
        stagedRequests.push('stage')
        staged.set('0', wrappedKey)
      },
      refreshAK: async () => {},
      fetchMetadata: async () => ({ key_version: 1 }),
      getKeyVersion: async () => 1,
      isReady: async () => false,
      channel: syncCodec.channel,
    })

    expect(await syncCodec.codec.decode(encoded, context)).toBe('hello')
    expect(stagedRequests).toEqual(['stage'])
    responder.stop()
  })
})
