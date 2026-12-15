/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable, tasksTable } from '@/db/tables'
import { deleteAttachment, getAttachment, putAttachment } from '@/lib/file-blob-storage'
import { openZip } from '@/lib/zip'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { exportArchive, type ArchiveExportDeps, type ArchiveExportOptions } from './archive-export'
import { archiveLimits, isMadeWithoutAttachments } from './archive-format'
import { importArchive, inspectArchive } from './archive-import'
import { clearAttachmentStore, createMemorySink, testImportDeps } from '@/test-utils/archive-fixtures'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

const user = { id: 'user-1', email: 'u1@example.com' }
const importer = { ...user, deviceId: 'device-1' }

const fileId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const attachmentPart = (id: string) => ({
  type: 'data-attachment',
  data: { localFileId: id, filename: 'notes.txt', mimeType: 'text/plain', size: 5 },
})

const storeFile = (id: string, text = 'hello') =>
  putAttachment({
    id,
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size: text.length,
    createdAt: 1,
    blob: new Blob([text]),
  })

const seedChat = async (parts: unknown[]) => {
  const db = getDb()
  await db.insert(chatThreadsTable).values({ id: 'thread-1', title: 'Trip' })
  await db.insert(chatMessagesTable).values({
    id: 'm1',
    chatThreadId: 'thread-1',
    role: 'user',
    parts: parts as typeof chatMessagesTable.$inferInsert.parts,
  })
}

const exportToFile = async (
  scope: Parameters<typeof exportArchive>[1] = { kind: 'full' },
  deps?: Partial<ArchiveExportDeps>,
  options: ArchiveExportOptions = { includeFiles: true },
) => {
  const memory = createMemorySink()
  const result = await exportArchive(
    getDb(),
    scope,
    user,
    memory.sink,
    () => {},
    new AbortController().signal,
    options,
    {
      getAttachment,
      limits: archiveLimits,
      ...deps,
    },
  )
  return { result, file: memory.toFile(), memory }
}

const entryNames = async (file: File) => {
  const { entries, close } = await openZip(file)
  await close()
  return entries.map(({ filename }) => filename)
}

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

describe('exportArchive', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  it('round-trips a full backup with its attachment through inspect and import', async () => {
    await seedChat([attachmentPart(fileId(1))])
    await storeFile(fileId(1))
    const { result, file } = await exportToFile()
    expect(result).toEqual({
      name: 'test.zip',
      files: 1,
      missingFiles: 0,
    })
    const names = await entryNames(file)
    expect(names[0]).toBe('manifest.json')
    expect(names).toContain('rows/chat_threads/000001.jsonl')
    expect(names).toContain(`files/${fileId(1)}`)
    expect(names.at(-1)).toBe('files.jsonl')

    await resetTestDatabase()
    await deleteAttachment(fileId(1))
    const preview = await inspectArchive(file, importer, testImportDeps())
    expect(preview.files).toEqual({ toRestore: 1, bytes: 5, alreadyPresent: 0, missing: 0 })
    const imported = await importArchive(getDb(), preview, importer, { report: () => {} })
    expect(imported.files).toEqual({ restored: 1, alreadyPresent: 0, missing: 0 })
    expect(imported.tables.chat_threads).toEqual({ upserted: 1 })
    expect(await (await getAttachment(fileId(1)))?.blob.text()).toBe('hello')
    expect((await getDb().select().from(chatMessagesTable)).map(({ id }) => id)).toEqual(['m1'])
  })

  it('splits a table into parts at the target size', async () => {
    const db = getDb()
    await db
      .insert(tasksTable)
      .values(Array.from({ length: 30 }, (_, n) => ({ id: `task-${n}`, item: 'x'.repeat(40) })))
    const { file } = await exportToFile({ kind: 'full' }, { limits: { partTargetBytes: 500 } })
    const taskParts = (await entryNames(file)).filter((name) => name.startsWith('rows/tasks/'))
    expect(taskParts.length).toBeGreaterThan(1)
    expect(taskParts[0]).toBe('rows/tasks/000001.jsonl')
  })

  it('counts a referenced attachment missing from this device, and leaves unreferenced ones out', async () => {
    await seedChat([attachmentPart(fileId(2))])
    await storeFile(fileId(3))
    const { result, file } = await exportToFile()
    expect(result.missingFiles).toBe(1)
    expect(result.files).toBe(0)
    expect((await entryNames(file)).some((name) => name.startsWith('files/'))).toBe(false)
  })

  it('gives a row larger than the part target a part of its own, measured in UTF-8 bytes, and imports it whole', async () => {
    // 1,000 code units but 3,000 bytes in UTF-8: both rows fit the 2,500-byte target when counted in characters, and
    // only the long one fits it alone when counted in bytes, so a character count would write a single part.
    const title = '字'.repeat(1000)
    await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title })
    await getDb().insert(chatThreadsTable).values({ id: 'thread-2', title: 'Short' })
    const lines = (await getDb().select().from(chatThreadsTable)).map((row) => `${JSON.stringify(row)}\n`)
    expect(lines.reduce((sum, line) => sum + line.length, 0)).toBeLessThan(2500)
    const { file } = await exportToFile({ kind: 'full' }, { limits: { partTargetBytes: 2500 } })
    expect((await entryNames(file)).filter((name) => name.startsWith('rows/chat_threads/'))).toEqual([
      'rows/chat_threads/000001.jsonl',
      'rows/chat_threads/000002.jsonl',
    ])

    await resetTestDatabase()
    const preview = await inspectArchive(file, importer, testImportDeps())
    await importArchive(getDb(), preview, importer, { report: () => {} })
    const threads = await getDb().select().from(chatThreadsTable)
    expect(threads.map((thread) => thread.title).sort()).toEqual(['Short', title].sort())
  })

  it('discards the partial file when aborted', async () => {
    await seedChat([])
    const controller = new AbortController()
    controller.abort()
    const memory = createMemorySink()
    await expect(
      exportArchive(getDb(), { kind: 'full' }, user, memory.sink, () => {}, controller.signal),
    ).rejects.toBeDefined()
    expect(memory.state.aborted).toBe(true)
  })

  it('stops mid-stream when aborted after rows were written, discarding the partial file', async () => {
    await seedChat([attachmentPart(fileId(7))])
    await storeFile(fileId(7))
    const controller = new AbortController()
    const memory = createMemorySink()
    const aborted = exportArchive(
      getDb(),
      { kind: 'full' },
      user,
      memory.sink,
      ({ phase, done }) => {
        if (phase === 'rows' && done > 0) {
          controller.abort()
        }
      },
      controller.signal,
      { includeFiles: true },
      { getAttachment, limits: archiveLimits },
    )
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    expect(memory.state.aborted).toBe(true)
  })

  it('exports one chat with only its rows and files', async () => {
    await seedChat([attachmentPart(fileId(4))])
    await storeFile(fileId(4))
    await getDb().insert(tasksTable).values({ id: 'task-1', item: 'not in a chat' })
    const { result, file } = await exportToFile({ kind: 'chat', threadId: 'thread-1' })
    expect(result.files).toBe(1)
    const names = await entryNames(file)
    expect(names.filter((name) => name.startsWith('rows/')).sort()).toEqual([
      'rows/chat_messages/000001.jsonl',
      'rows/chat_threads/000001.jsonl',
    ])
  })

  it("leaves another chat's files and a deleted message's files out of a chat's archive", async () => {
    const db = getDb()
    await seedChat([attachmentPart(fileId(4))])
    await db.insert(chatMessagesTable).values({
      id: 'm2',
      chatThreadId: 'thread-1',
      role: 'user',
      parts: [attachmentPart(fileId(5))] as typeof chatMessagesTable.$inferInsert.parts,
      deletedAt: new Date().toISOString(),
    })
    await db.insert(chatThreadsTable).values({ id: 'thread-2', title: 'Other' })
    await db.insert(chatMessagesTable).values({
      id: 'm3',
      chatThreadId: 'thread-2',
      role: 'user',
      parts: [attachmentPart(fileId(6))] as typeof chatMessagesTable.$inferInsert.parts,
    })
    await Promise.all([4, 5, 6].map((n) => storeFile(fileId(n))))
    const { result, file } = await exportToFile({ kind: 'chat', threadId: 'thread-1' })
    expect(result.files).toBe(1)
    expect((await entryNames(file)).filter((name) => name.startsWith('files/'))).toEqual([`files/${fileId(4)}`])
  })

  it('writes no files, an empty index and an excluded marker when attachments are left out, and still imports', async () => {
    await seedChat([attachmentPart(fileId(8))])
    await storeFile(fileId(8))
    const { result, file } = await exportToFile({ kind: 'full' }, undefined, { includeFiles: false })
    expect(result).toEqual({ name: 'test.zip', files: 0, missingFiles: 0 })
    const names = await entryNames(file)
    expect(names.some((name) => name.startsWith('files/'))).toBe(false)
    expect(names.at(-1)).toBe('files.jsonl')

    await resetTestDatabase()
    const preview = await inspectArchive(file, importer, testImportDeps())
    expect(preview.manifest.attachments).toBe('excluded')
    expect(isMadeWithoutAttachments(preview.manifest)).toBe(true)
    expect(preview.files.toRestore).toBe(0)
    await importArchive(getDb(), preview, importer, { report: () => {} })
    expect((await getDb().select().from(chatMessagesTable)).map(({ id }) => id)).toEqual(['m1'])
  })

  it('leaves the manifest field out when attachments are included', async () => {
    await seedChat([])
    const { file } = await exportToFile()
    const preview = await inspectArchive(file, importer, testImportDeps())
    expect(preview.manifest.attachments).toBeUndefined()
    expect(isMadeWithoutAttachments(preview.manifest)).toBe(false)
  })
})
