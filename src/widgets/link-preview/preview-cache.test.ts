/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'bun:test'
import { linkPreviewDatabaseName } from '@/lib/local-data-owner'
import { deleteIndexedDbDatabase } from '@/lib/platform'
import {
  forgetPreviewMessages,
  readPreviewCache,
  unavailableForMs,
  writePreviewUnavailable,
  writePreviewValue,
} from './preview-cache'

const thumbnail = (byte: number, type = 'image/webp') => new Blob([new Uint8Array([byte])], { type })

const messageId = 'message-1'

const page = { title: 'Example', summary: null, siteName: null, previewImageUrl: null }

const bytesOf = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())]

type RawRecord = { value?: { bytes?: unknown }; messageIds?: string[] }

/** The raw record IndexedDB holds for `url` in `store`, read without listing a message. */
const rawRecord = async (store: 'images' | 'pages', url: string): Promise<RawRecord | undefined> => {
  const request = indexedDB.open(linkPreviewDatabaseName())
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const get = db.transaction(store).objectStore(store).get(url)
  const record = await new Promise<RawRecord | undefined>((resolve, reject) => {
    get.onsuccess = () => resolve(get.result)
    get.onerror = () => reject(get.error)
  })
  db.close()
  return record
}

beforeEach(async () => {
  await deleteIndexedDbDatabase(linkPreviewDatabaseName())
})

describe('link preview cache', () => {
  it('knows nothing about a URL it has not stored', async () => {
    expect(await readPreviewCache('images', 'https://example.com/missing.png', messageId)).toBeNull()
    expect(await readPreviewCache('pages', 'https://example.com/missing', messageId)).toBeNull()
  })

  it('reads back a thumbnail with its type, stored as an ArrayBuffer', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', messageId, thumbnail(7, 'image/png'))

    const cached = await readPreviewCache('images', 'https://example.com/a.png', messageId)
    expect(cached?.status).toBe('hit')
    const blob = cached?.status === 'hit' ? cached.value : null
    expect(blob?.type).toBe('image/png')
    expect(blob && (await bytesOf(blob))).toEqual([7])
    expect((await rawRecord('images', 'https://example.com/a.png'))?.value?.bytes).toBeInstanceOf(ArrayBuffer)
  })

  it('reads back page details', async () => {
    await writePreviewValue('pages', 'https://example.com/article', messageId, page)

    expect(await readPreviewCache('pages', 'https://example.com/article', messageId)).toEqual({
      status: 'hit',
      value: page,
    })
  })

  it('keeps images and pages apart', async () => {
    await writePreviewValue('pages', 'https://example.com/same', messageId, page)

    expect(await readPreviewCache('images', 'https://example.com/same', messageId)).toBeNull()
  })

  it('replaces an earlier value for the same URL', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', messageId, thumbnail(1), 1)
    await writePreviewValue('images', 'https://example.com/a.png', messageId, thumbnail(2), 2)

    const cached = await readPreviewCache('images', 'https://example.com/a.png', messageId)
    expect(cached?.status === 'hit' && (await bytesOf(cached.value))).toEqual([2])
  })

  it('remembers a failure for 12 hours, then forgets it', async () => {
    await writePreviewUnavailable('pages', 'https://example.com/down', messageId, 1_000)

    expect(
      await readPreviewCache('pages', 'https://example.com/down', messageId, 1_000 + unavailableForMs - 1),
    ).toEqual({
      status: 'unavailable',
    })
    expect(await readPreviewCache('pages', 'https://example.com/down', messageId, 1_000 + unavailableForMs)).toBeNull()
  })

  it('replaces a remembered failure once the URL loads', async () => {
    await writePreviewUnavailable('images', 'https://example.com/a.png', messageId, 1)
    await writePreviewValue('images', 'https://example.com/a.png', messageId, thumbnail(3), 2)

    expect((await readPreviewCache('images', 'https://example.com/a.png', messageId, 2))?.status).toBe('hit')
  })

  it('keeps the newest 500 records and prunes the oldest', async () => {
    for (let index = 0; index < 502; index++) {
      await writePreviewValue('images', `https://example.com/${index}.png`, messageId, thumbnail(index % 256), index)
    }

    expect(await readPreviewCache('images', 'https://example.com/0.png', messageId)).toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/1.png', messageId)).toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/2.png', messageId)).not.toBeNull()
    expect(await readPreviewCache('images', 'https://example.com/501.png', messageId)).not.toBeNull()
  })

  it('lists every message that read or wrote a record, once each', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', 'message-1', thumbnail(1))
    await readPreviewCache('images', 'https://example.com/a.png', 'message-2')
    await readPreviewCache('images', 'https://example.com/a.png', 'message-2')
    await writePreviewUnavailable('images', 'https://example.com/a.png', 'message-3')

    expect((await rawRecord('images', 'https://example.com/a.png'))?.messageIds).toEqual([
      'message-1',
      'message-2',
      'message-3',
    ])
  })
})

describe('forgetPreviewMessages', () => {
  it('deletes the values and failures only the deleted messages listed, in both stores', async () => {
    await writePreviewValue('images', 'https://example.com/a.png', 'deleted', thumbnail(1))
    await writePreviewUnavailable('images', 'https://example.com/b.png', 'deleted')
    await writePreviewValue('pages', 'https://example.com/article', 'deleted', page)
    await writePreviewValue('images', 'https://example.com/c.png', 'kept', thumbnail(2))

    await forgetPreviewMessages(['deleted'])

    expect(await rawRecord('images', 'https://example.com/a.png')).toBeUndefined()
    expect(await rawRecord('images', 'https://example.com/b.png')).toBeUndefined()
    expect(await rawRecord('pages', 'https://example.com/article')).toBeUndefined()
    expect((await rawRecord('images', 'https://example.com/c.png'))?.messageIds).toEqual(['kept'])
  })

  it('keeps a record another message still shows, without the deleted message', async () => {
    await writePreviewValue('pages', 'https://example.com/article', 'deleted', page)
    await readPreviewCache('pages', 'https://example.com/article', 'kept')

    await forgetPreviewMessages(['deleted'])

    expect((await rawRecord('pages', 'https://example.com/article'))?.messageIds).toEqual(['kept'])
  })

  it('deletes a record when every message listing it is deleted at once', async () => {
    await writePreviewValue('pages', 'https://example.com/article', 'first', page)
    await readPreviewCache('pages', 'https://example.com/article', 'second')

    await forgetPreviewMessages(['first', 'second'])

    expect(await rawRecord('pages', 'https://example.com/article')).toBeUndefined()
  })

  it('starts over from a version 1 cache, whose records list no messages', async () => {
    const request = indexedDB.open(linkPreviewDatabaseName(), 1)
    request.onupgradeneeded = () => {
      for (const name of ['images', 'pages']) {
        request.result.createObjectStore(name, { keyPath: 'url' }).createIndex('storedAt', 'storedAt')
      }
      request.transaction?.objectStore('pages').put({ url: 'https://example.com/old', storedAt: 1, value: page })
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()

    expect(await readPreviewCache('pages', 'https://example.com/old', messageId)).toBeNull()
    await writePreviewValue('pages', 'https://example.com/new', messageId, page)
    await forgetPreviewMessages([messageId])
    expect(await rawRecord('pages', 'https://example.com/new')).toBeUndefined()
  })
})
