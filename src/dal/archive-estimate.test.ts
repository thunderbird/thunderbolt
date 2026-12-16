/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import { putAttachment } from '@/lib/file-blob-storage'
import { clearAttachmentStore, createMemorySink } from '@/test-utils/archive-fixtures'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { exportArchive } from './archive-export'
import { estimateArchive, perFileOverheadBytes } from './archive-estimate'
import { fileEntryName, utf8Bytes } from './archive-format'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

const user = { id: 'user-1', email: 'u1@example.com' }
const live = () => new AbortController().signal
/** What the estimate adds for one stored file besides its bytes. */
const fileOverhead = (id: string) => perFileOverheadBytes + 2 * utf8Bytes(fileEntryName(id))

/** The saved size of an export of `scope`. */
const exportedBytes = async (threadId: string, includeFiles: boolean) => {
  const memory = createMemorySink()
  await exportArchive(getDb(), { kind: 'chat', threadId }, user, memory.sink, () => {}, live(), { includeFiles })
  return memory.toFile().size
}
const fileId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const storeFile = (id: string, text: string) =>
  putAttachment({
    id,
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size: text.length,
    createdAt: 1,
    blob: new Blob([text]),
  })

const seedChat = async (threadId: string, fileIds: string[]) => {
  const db = getDb()
  await db.insert(chatThreadsTable).values({ id: threadId, title: threadId })
  await db.insert(chatMessagesTable).values({
    id: `m-${threadId}`,
    chatThreadId: threadId,
    role: 'user',
    parts: fileIds.map((id) => ({
      type: 'data-attachment',
      data: { localFileId: id, filename: 'notes.txt', mimeType: 'text/plain', size: 5 },
    })) as typeof chatMessagesTable.$inferInsert.parts,
  })
}

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

describe('estimateArchive', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  it('sums the stored sizes of the referenced files, skipping missing and unreferenced ones', async () => {
    await seedChat('t1', [fileId(1), fileId(2), fileId(3)])
    await storeFile(fileId(1), 'hello')
    await storeFile(fileId(2), 'abcdefghij')
    await storeFile(fileId(9), 'not referenced')

    const estimate = await estimateArchive(getDb(), { kind: 'full' }, live())

    expect(estimate.fileBytes).toBe(15 + fileOverhead(fileId(1)) + fileOverhead(fileId(2)))
    expect(estimate.rowBytes).toBeGreaterThan(0)
  })

  it('counts only the chat when scoped to one', async () => {
    await seedChat('t1', [fileId(1)])
    await seedChat('t2', [fileId(2)])
    await storeFile(fileId(1), 'hello')
    await storeFile(fileId(2), 'abcdefghij')

    const chat = await estimateArchive(getDb(), { kind: 'chat', threadId: 't2' }, live())
    const full = await estimateArchive(getDb(), { kind: 'full' }, live())

    expect(chat.fileBytes).toBe(10 + fileOverhead(fileId(2)))
    expect(chat.rowBytes).toBeLessThan(full.rowBytes)
  })

  it('is never smaller than the saved file, with or without attachments', async () => {
    await seedChat('t1', [fileId(1)])
    await storeFile(fileId(1), 'hello')
    const estimate = await estimateArchive(getDb(), { kind: 'chat', threadId: 't1' }, live())

    expect(await exportedBytes('t1', true)).toBeLessThanOrEqual(estimate.rowBytes + estimate.fileBytes)
    expect(await exportedBytes('t1', false)).toBeLessThanOrEqual(estimate.rowBytes)
  })

  it('stops when its signal is aborted', async () => {
    await seedChat('t1', [])
    const controller = new AbortController()
    controller.abort()

    await expect(estimateArchive(getDb(), { kind: 'full' }, controller.signal)).rejects.toThrow()
  })
})
