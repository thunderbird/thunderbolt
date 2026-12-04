/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'bun:test'
import { previewImageDatabaseName } from '@/lib/local-data-owner'
import { deleteIndexedDbDatabase } from '@/lib/platform'
import { getCachedPreviewImage, putCachedPreviewImage } from './image-cache'

const thumbnail = (byte: number, type = 'image/webp') => new Blob([new Uint8Array([byte])], { type })

const bytesOf = async (blob: Blob | null) => (blob ? [...new Uint8Array(await blob.arrayBuffer())] : null)

/** The raw record IndexedDB holds for `url`. */
const rawRecord = async (url: string): Promise<{ bytes?: unknown } | undefined> => {
  const request = indexedDB.open(previewImageDatabaseName())
  const db = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)))
  const get = db.transaction('thumbnails').objectStore('thumbnails').get(url)
  const record = await new Promise<{ bytes?: unknown } | undefined>(
    (resolve) => (get.onsuccess = () => resolve(get.result)),
  )
  db.close()
  return record
}

beforeEach(async () => {
  await deleteIndexedDbDatabase(previewImageDatabaseName())
})

describe('preview image cache', () => {
  it('returns null for a URL it has not cached', async () => {
    expect(await getCachedPreviewImage('https://example.com/missing.png')).toBeNull()
  })

  it('reads back the bytes and type it stored, as an ArrayBuffer record', async () => {
    await putCachedPreviewImage('https://example.com/a.png', thumbnail(7, 'image/png'))

    const cached = await getCachedPreviewImage('https://example.com/a.png')
    expect(cached?.type).toBe('image/png')
    expect(await bytesOf(cached)).toEqual([7])
    expect((await rawRecord('https://example.com/a.png'))?.bytes).toBeInstanceOf(ArrayBuffer)
  })

  it('replaces an earlier thumbnail for the same URL', async () => {
    await putCachedPreviewImage('https://example.com/a.png', thumbnail(1), 1)
    await putCachedPreviewImage('https://example.com/a.png', thumbnail(2), 2)

    expect(await bytesOf(await getCachedPreviewImage('https://example.com/a.png'))).toEqual([2])
  })

  it('keeps the newest 500 thumbnails and prunes the oldest', async () => {
    for (let index = 0; index < 502; index++) {
      await putCachedPreviewImage(`https://example.com/${index}.png`, thumbnail(index % 256), index)
    }

    expect(await getCachedPreviewImage('https://example.com/0.png')).toBeNull()
    expect(await getCachedPreviewImage('https://example.com/1.png')).toBeNull()
    expect(await getCachedPreviewImage('https://example.com/2.png')).not.toBeNull()
    expect(await getCachedPreviewImage('https://example.com/501.png')).not.toBeNull()
  })
})
