/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { generateAK, generateDEK, wrapDEK } from '../../../shared/sync/crypto/primitives'
import { createKeyringCodec } from '../../../shared/sync/encryption/codec'
import { toUploadOperations } from '../../../shared/sync/encryption/upload-encoder'
import { createEncryptionMiddleware } from '../../../shared/sync/encryption-middleware'
import type { SyncDataBucket } from '../../../shared/sync/sync-transform'

describe('shared sync core in the CLI', () => {
  it('round-trips an encrypted row through the shared schema, encoder and middleware', async () => {
    const keyId = '0'
    const ak = await generateAK()
    const dek = await generateDEK(true)
    const wrappedDek = await wrapDEK(dek, ak, keyId)
    const { codec } = createKeyringCodec(
      {
        getAK: async () => ak,
        getDEK: async (id) => (id === keyId ? wrappedDek : null),
        getPrimaryKeyId: async () => keyId,
      },
      null,
    )

    const plaintext = 'a secret setting'
    const [encoded] = await toUploadOperations(
      [{ op: 'PUT', table: 'settings', id: 'setting-1', opData: { key: 'note', value: plaintext } }],
      true,
      codec,
    )
    expect(String(encoded.data?.value)).toStartWith('__enc:v2:')

    const bucket: SyncDataBucket = {
      bucket: 'user',
      data: [{ object_type: 'settings', object_id: 'setting-1', op: 'PUT', checksum: 0, op_id: '1', data: JSON.stringify(encoded.data) }],
    }
    const middleware = createEncryptionMiddleware(codec, () => Promise.resolve(true))
    const decoded = await middleware.transform(bucket)
    const row = JSON.parse(decoded.data[0].data as string) as { key: string; value: string }

    expect(row.value).toBe(plaintext)
  })
})
