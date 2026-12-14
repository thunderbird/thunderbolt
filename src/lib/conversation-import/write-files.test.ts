/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import type { StoredFile } from '@/lib/file-blob-storage'
import { buildTestArchive } from '@/test-utils/archive-fixtures'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { ConversationFileTarget } from './files'
import type { ConversationSelection } from './read-files'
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
    expect(result).toEqual({ files: { restored: 1, alreadyPresent: 0, missing: 2 }, written: ['id-a'] })
    expect(progress).toEqual([1, 2, 3])
    const file = stored.get('id-a')!
    expect(file).toMatchObject({ filename: 'a.png', mimeType: 'image/png', size: 3, createdAt: 1_700_000_000_000 })
    expect(file.blob.type).toBe('image/png')
    expect([...new Uint8Array(await file.blob.arrayBuffer())]).toEqual([1, 2, 3])
  })
})

describe('importConversations', () => {
  const selection = async (payload: unknown): Promise<ConversationSelection> => ({
    source: 'conversations',
    payload,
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
        inputConversations: 0,
        importedConversations: 0,
        importedMessages: 0,
        omittedMessages: 0,
        omittedContentParts: 0,
        unselectedNodes: 0,
      },
      files: { imported: 1, bytes: 3, omitted: 0 },
    },
    files: {
      archive: await buildTestArchive([{ name: 'a.png', bytes: new Uint8Array([1, 2, 3]) }]),
      targets: [target('id-a', 'a.png', 3)],
      bytes: 3,
    },
  })
  const payload = {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    user: { id: 'chatgpt-import', email: null },
    tables: { chat_threads: [{ id: '0190c5a2-7b3c-7000-8000-000000000001', title: 'Imported' }], chat_messages: [] },
  }

  it('stores the files, then the rows, and reports both', async () => {
    const { stored, deps } = fakeStore()
    const result = await importConversations(getDb(), await selection(payload), user, () => {}, deps)
    expect(result).toMatchObject({
      tables: { chat_threads: { upserted: 1 } },
      files: { restored: 1, alreadyPresent: 0, missing: 0 },
    })
    expect(stored.has('id-a')).toBe(true)
  })

  it('removes the files it stored when the rows fail, so nothing is left unreachable', async () => {
    const { stored, deps } = fakeStore()
    await expect(importConversations(getDb(), await selection('not an export'), user, () => {}, deps)).rejects.toThrow()
    expect(stored.size).toBe(0)
  })
})
