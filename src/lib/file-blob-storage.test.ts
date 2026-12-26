/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { describe, expect, it, spyOn } from 'bun:test'
import {
  getAttachment,
  attachmentSizes,
  hasAttachment,
  putAttachment,
  putAttachments,
  storedAttachmentIds,
  type StoredFile,
} from './file-blob-storage'
import { attachmentDatabaseName } from './local-data-owner'

const makeFile = (id: string): StoredFile => ({
  id,
  filename: `${id}.docx`,
  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size: 3,
  createdAt: 0,
  blob: new Blob([new Uint8Array([1, 2, 3])]),
})

/** The two shapes of bytes a stored record may hold. */
type RawRecord = { bytes?: ArrayBuffer; blob?: Blob }

/** The raw record IndexedDB holds for `id`. */
const rawRecord = async (id: string): Promise<RawRecord> => {
  const request = indexedDB.open(attachmentDatabaseName())
  const db = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)))
  const get = db.transaction('attachments').objectStore('attachments').get(id)
  const record = await new Promise<RawRecord>((resolve) => (get.onsuccess = () => resolve(get.result)))
  db.close()
  return record
}

describe('putAttachments', () => {
  it('stores every record of a valid batch', async () => {
    await putAttachments([makeFile('batch-a'), makeFile('batch-b')])

    expect(await getAttachment('batch-a')).not.toBeNull()
    expect(await getAttachment('batch-b')).not.toBeNull()
  })

  it('stores the bytes as an ArrayBuffer, not a Blob, and reads them back as a Blob of the file type', async () => {
    await putAttachment(makeFile('as-bytes'))

    const raw = await rawRecord('as-bytes')
    expect(raw.bytes).toBeInstanceOf(ArrayBuffer)
    expect(raw.blob).toBeUndefined()
    const file = await getAttachment('as-bytes')
    expect(file?.blob.type).toBe(makeFile('as-bytes').mimeType)
    expect([...new Uint8Array(await file!.blob.arrayBuffer())]).toEqual([1, 2, 3])
  })

  it('stores nothing when one record is invalid, and says which files could not be saved', async () => {
    const { id: _id, ...withoutId } = makeFile('unused')
    const invalid = withoutId as StoredFile

    await expect(putAttachments([makeFile('rolled-back'), invalid])).rejects.toThrow(
      'Could not save "rolled-back.docx", "unused.docx" in this browser\'s local storage',
    )
    expect(await getAttachment('rolled-back')).toBeNull()
  })
})

describe('getAttachment', () => {
  // The fake IndexedDB under Bun does not keep a Blob's bytes, so this checks only that such a record is not converted.
  it('reads a record stored with its bytes as a Blob as it is', async () => {
    await putAttachment(makeFile('seed'))
    const request = indexedDB.open(attachmentDatabaseName())
    const db = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)))
    const tx = db.transaction('attachments', 'readwrite')
    tx.objectStore('attachments').put(makeFile('old-format'))
    await new Promise((resolve) => (tx.oncomplete = resolve))
    db.close()

    const raw = await rawRecord('old-format')
    expect(raw.blob).toBeDefined()
    expect((await getAttachment('old-format'))?.blob).toEqual(raw.blob!)
  })
})

describe('hasAttachment', () => {
  it('says whether a record is stored', async () => {
    await putAttachment(makeFile('present-file'))

    expect(await hasAttachment('present-file')).toBe(true)
    expect(await hasAttachment('absent-file')).toBe(false)
  })
})

describe('storedAttachmentIds', () => {
  it('lists the ids that are stored, in one lookup', async () => {
    await putAttachment(makeFile('stored-a'))
    expect(await storedAttachmentIds(['stored-a', 'absent-b'])).toEqual(new Set(['stored-a']))
    expect(await storedAttachmentIds([])).toEqual(new Set())
  })

  it('rejects when the transaction aborts', async () => {
    const getKey = IDBObjectStore.prototype.getKey
    const spy = spyOn(IDBObjectStore.prototype, 'getKey').mockImplementation(function (this: IDBObjectStore, key) {
      const request = getKey.call(this, key)
      this.transaction.abort()
      return request
    })
    try {
      await expect(storedAttachmentIds(['stored-a'])).rejects.toThrow('Failed to look up attachments')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('attachmentSizes', () => {
  it('reads the sizes of the given ids that are stored, without the bytes', async () => {
    await putAttachments([
      { ...makeFile('size-a'), size: 7 },
      { ...makeFile('size-b'), size: 11 },
      makeFile('size-other'),
    ])

    const sizes = await attachmentSizes(new Set(['size-a', 'size-b', 'size-gone']))

    expect(sizes).toEqual(
      new Map([
        ['size-a', 7],
        ['size-b', 11],
      ]),
    )
  })

  it('finds ids scattered among many unrelated files, missing ones included', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `scan-${String(i).padStart(2, '0')}`)
    await putAttachments(ids.map((id, i) => ({ ...makeFile(id), size: i + 1 })))

    const sizes = await attachmentSizes(new Set(['scan-03', 'scan-00', 'scan-03x', 'scan-49', 'scan-27', 'scan-zz']))

    expect(sizes).toEqual(
      new Map([
        ['scan-00', 1],
        ['scan-03', 4],
        ['scan-27', 28],
        ['scan-49', 50],
      ]),
    )
  })

  it('returns nothing for no ids', async () => {
    expect(await attachmentSizes(new Set())).toEqual(new Map())
  })

  it('reads the size of a record written before the bytes were stored as an ArrayBuffer', async () => {
    // Creates the store. If this test ran first, the open below would make an empty database, throw, and block
    // every later test in the file for good.
    await putAttachment(makeFile('size-legacy'))
    const request = indexedDB.open(attachmentDatabaseName())
    const db = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)))
    const tx = db.transaction('attachments', 'readwrite')
    tx.objectStore('attachments').put({ ...makeFile('size-legacy'), size: 3 })
    await new Promise((resolve) => (tx.oncomplete = resolve))
    db.close()

    expect((await attachmentSizes(new Set(['size-legacy']))).get('size-legacy')).toBe(3)
  })

  it('adds the size index to a version 1 database that already holds files', async () => {
    await new Promise((resolve) => (indexedDB.deleteDatabase(attachmentDatabaseName()).onsuccess = resolve))
    const v1 = indexedDB.open(attachmentDatabaseName(), 1)
    v1.onupgradeneeded = () =>
      void v1.result.createObjectStore('attachments', { keyPath: 'id' }).put({ ...makeFile('old'), size: 5 })
    const old = await new Promise<IDBDatabase>((resolve) => (v1.onsuccess = () => resolve(v1.result)))
    old.close()

    expect((await attachmentSizes(new Set(['old']))).get('old')).toBe(5)
  })
})
