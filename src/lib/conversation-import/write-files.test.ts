/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import type { StoredFile } from '@/lib/file-blob-storage'
import { buildTestArchive } from '@/test-utils/archive-fixtures'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { ArchiveImportError } from '@/dal/archive-format'
import type { ConversationFileTarget } from './files'
import type { ConversationPayload } from './index'
import { readConversationArchive, type ConversationSelection } from './read-files'
import { importConversations, storeConversationFiles, type ConversationFileDeps } from './write-files'

const target = (id: string, entryName: string, size: number): ConversationFileTarget => ({
  id,
  entryName,
  filename: entryName,
  mimeType: 'image/png',
  size,
})

const fakeStore = () => {
  const stored = new Map<string, StoredFile>()
  const deps: ConversationFileDeps = {
    putAttachment: async (file) => void stored.set(file.id, file),
    deleteAttachment: async (id) => void stored.delete(id),
    now: () => 1_700_000_000_000,
  }
  return { stored, deps }
}

const user = { id: 'user-1', email: 'me@example.com', deviceId: 'device-1' }

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(resetTestDatabase)

describe('storeConversationFiles', () => {
  it('stores what the ZIP holds and counts what it no longer does as missing', async () => {
    const archive = await buildTestArchive([
      { name: 'a.png', bytes: new Uint8Array([1, 2, 3]) },
      { name: 'b.png', bytes: new Uint8Array([4]) },
    ])
    const plan = {
      archive,
      targets: [target('id-a', 'a.png', 3), target('id-b', 'b.png', 99), target('id-c', 'c.png', 1)],
      bytes: 103,
    }
    const { stored, deps } = fakeStore()
    const progress: number[] = []
    const result = await storeConversationFiles(plan, ({ done }) => progress.push(done), deps)
    expect(result).toEqual({
      files: { restored: 1, alreadyPresent: 0, missing: 2 },
      written: ['id-a'],
      missing: new Set(['id-b', 'id-c']),
    })
    expect(progress).toEqual([1, 2, 3])
    const file = stored.get('id-a')!
    expect(file).toMatchObject({ filename: 'a.png', mimeType: 'image/png', size: 3, createdAt: 1_700_000_000_000 })
    expect(file.blob.type).toBe('image/png')
    expect([...new Uint8Array(await file.blob.arrayBuffer())]).toEqual([1, 2, 3])
  })

  it('refuses a ZIP that no longer opens the way the preview does', async () => {
    const archive = new File([new Uint8Array([1, 2, 3, 4])], 'export.zip', { type: 'application/zip' })
    const { stored, deps } = fakeStore()
    const error = await storeConversationFiles(
      { archive, targets: [target('id-a', 'a.png', 3)], bytes: 3 },
      () => {},
      deps,
    ).catch((caught: unknown) => caught)
    const previewError = await readConversationArchive(archive).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ArchiveImportError)
    expect((error as ArchiveImportError).code).toBe((previewError as ArchiveImportError).code)
    expect(stored.size).toBe(0)
  })

  it('removes the files it stored when a later write fails, then rethrows', async () => {
    const archive = await buildTestArchive([
      { name: 'a.png', bytes: new Uint8Array([1]) },
      { name: 'b.png', bytes: new Uint8Array([2]) },
    ])
    const { stored, deps } = fakeStore()
    const failing: ConversationFileDeps = {
      ...deps,
      putAttachment: async (file) => {
        if (file.id === 'id-b') {
          throw new Error('QuotaExceededError')
        }
        await deps.putAttachment(file)
      },
    }
    const plan = { archive, targets: [target('id-a', 'a.png', 1), target('id-b', 'b.png', 1)], bytes: 2 }
    await expect(storeConversationFiles(plan, () => {}, failing)).rejects.toThrow('QuotaExceededError')
    expect(stored.size).toBe(0)
  })
  it('keeps the write error when a rollback delete fails too', async () => {
    const archive = await buildTestArchive([
      { name: 'a.png', bytes: new Uint8Array([1]) },
      { name: 'b.png', bytes: new Uint8Array([2]) },
    ])
    const { deps } = fakeStore()
    const failing: ConversationFileDeps = {
      ...deps,
      putAttachment: async (file) => {
        if (file.id === 'id-b') {
          throw new Error('QuotaExceededError')
        }
      },
      deleteAttachment: async () => {
        throw new Error('delete failed')
      },
    }
    const plan = { archive, targets: [target('id-a', 'a.png', 1), target('id-b', 'b.png', 1)], bytes: 2 }
    await expect(storeConversationFiles(plan, () => {}, failing)).rejects.toThrow('QuotaExceededError')
  })
})

describe('importConversations', () => {
  const threadId = '0190c5a2-7b3c-7000-8000-000000000001'
  const attachmentPart = (id: string) => ({
    type: 'data-attachment' as const,
    data: { localFileId: id, filename: `${id}.png`, mimeType: 'image/png' },
  })
  const payload: ConversationPayload = {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    user: { id: 'chatgpt-import', email: null },
    tables: {
      chat_threads: [{ id: threadId, title: 'Imported' }],
      chat_messages: [
        {
          id: '0190c5a2-7b3c-7000-8000-000000000002',
          chatThreadId: threadId,
          parentId: null,
          role: 'user',
          content: 'Look',
          parts: [{ type: 'text', text: 'Look' }, attachmentPart('id-a')],
          modelId: null,
          metadata: {},
        },
        {
          id: '0190c5a2-7b3c-7000-8000-000000000003',
          chatThreadId: threadId,
          parentId: '0190c5a2-7b3c-7000-8000-000000000002',
          role: 'assistant',
          content: '',
          parts: [attachmentPart('id-gone')],
          modelId: null,
          metadata: {},
        },
      ],
    },
  }
  const selection = async (rows: ConversationPayload): Promise<ConversationSelection> => ({
    source: 'conversations',
    payload: rows,
    summary: {
      totalRows: 0,
      exportedAtLabel: null,
      sourceEmail: null,
      accountMismatch: false,
      chat: null,
      memoryContent: null,
      sensitive: null,
    },
    conversations: {
      source: 'ChatGPT',
      stats: {
        inputConversations: 1,
        importedConversations: 1,
        importedMessages: 2,
        omittedMessages: 0,
        omittedContentParts: 0,
        unselectedNodes: 0,
      },
      files: { imported: 2, bytes: 4, omitted: 0 },
    },
    files: {
      archive: await buildTestArchive([{ name: 'a.png', bytes: new Uint8Array([1, 2, 3]) }]),
      targets: [target('id-a', 'a.png', 3), target('id-gone', 'gone.png', 1)],
      bytes: 4,
    },
  })

  it('stores the files, then the rows without the parts of a file that could not be stored', async () => {
    const { stored, deps } = fakeStore()
    const result = await importConversations(getDb(), await selection(payload), user, () => {}, deps)
    expect(result).toMatchObject({
      tables: { chat_threads: { upserted: 1 }, chat_messages: { upserted: 1 } },
      files: { restored: 1, alreadyPresent: 0, missing: 1 },
    })
    expect([...stored.keys()]).toEqual(['id-a'])
  })

  it('removes the files it stored when the rows fail, so nothing is left unreachable', async () => {
    const { stored, deps } = fakeStore()
    const rejected = { ...payload, schemaVersion: 999 }
    await expect(importConversations(getDb(), await selection(rejected), user, () => {}, deps)).rejects.toThrow(
      'schemaVersion',
    )
    expect(stored.size).toBe(0)
  })
})
