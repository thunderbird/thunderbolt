/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'bun:test'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'
import { deleteIndexedDbDatabase } from '@/lib/platform'
import { readPreviewCache, unavailableForMs, writePreviewUnavailable, writePreviewValue } from './preview-cache'

const thumbnail = (byte: number, type = 'image/webp') => new Blob([new Uint8Array([byte])], { type })

const page = { title: 'Example', summary: null, siteName: null, previewImageUrl: null }

const bytesOf = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())]

/** The raw record IndexedDB holds for `url` in the images store. */
const rawImageRecord = async (url: string): Promise<{ value?: { bytes?: unknown } } | undefined> => {
  const request = indexedDB.open(linkPreviewDatabaseName())
  const db = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)))
  const get = db.transaction('images').objectStore('images').get(url)
  const record = await new Promise<{ value?: { bytes?: unknown } } | undefined>(
    (resolve) => (get.onsuccess = () => resolve(get.result)),
  )
  db.close()
  return record
}

beforeEach(async () => {
  await deleteIndexedDbDatabase(linkPreviewDatabaseName())
})

describe('link preview cache', () => {
  it('knows nothing about a URL it has not stored', async () => {
    expect(await readPreviewCache('images', 'https://example.com/missing.png')).toBeNull()
    expect(await readPreviewCache('pages', 'https://example.com/missing')).toBeNull()
  })

  it('reads back a thumbnail with its type, stored as an ArrayBuffer', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', thumbnail(7, 'image/png'))

    const cached = await readPreviewCache('images', 'https://example.com/a.png')
    expect(cached?.status).toBe('hit')
    const blob = cached?.status === 'hit' ? cached.value : null
    expect(blob?.type).toBe('image/png')
    expect(blob && (await bytesOf(blob))).toEqual([7])
    expect((await rawImageRecord('https://example.com/a.png'))?.value?.bytes).toBeInstanceOf(ArrayBuffer)
  })

  it('reads back page details', async () => {
    await writePreviewValue('pages', 'https://example.com/article', page)

    expect(await readPreviewCache('pages', 'https://example.com/article')).toEqual({ status: 'hit', value: page })
  })

  it('keeps images and pages apart', async () => {
    await writePreviewValue('pages', 'https://example.com/same', page)

    expect(await readPreviewCache('images', 'https://example.com/same')).toBeNull()
  })

  it('replaces an earlier value for the same URL', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', thumbnail(1), 1)
    await writePreviewValue('images', 'https://example.com/a.png', thumbnail(2), 2)

    const cached = await readPreviewCache('images', 'https://example.com/a.png')
    expect(cached?.status === 'hit' && (await bytesOf(cached.value))).toEqual([2])
  })

  it('remembers a failure for 12 hours, then forgets it', async () => {
    await writePreviewUnavailable('pages', 'https://example.com/down', 1_000)

    expect(await readPreviewCache('pages', 'https://example.com/down', 1_000 + unavailableForMs - 1)).toEqual({
      status: 'unavailable',
    })
    expect(await readPreviewCache('pages', 'https://example.com/down', 1_000 + unavailableForMs)).toBeNull()
  })

  it('replaces a remembered failure once the URL loads', async () => {
    await writePreviewUnavailable('images', 'https://example.com/a.png', 1)
    await writePreviewValue('images', 'https://example.com/a.png', thumbnail(3), 2)

    expect((await readPreviewCache('images', 'https://example.com/a.png', 2))?.status).toBe('hit')
  })

  it('keeps the newest 500 records and prunes the oldest', async () => {
    for (let index = 0; index < 502; index++) {
      await writePreviewValue('images', `https://example.com/${index}.png`, thumbnail(index % 256), index)
    }

    expect(await readPreviewCache('images', 'https://example.com/0.png')).toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/1.png')).toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/2.png')).not.toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/501.png')).not.toBeNull()
  })
})
