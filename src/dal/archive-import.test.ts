/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { getDb } from '@/db/database'
import {
  agentsTable,
  chatMessagesTable,
  chatThreadsTable,
  projectsTable,
  providerConnectionSecretsTable,
  tasksTable,
} from '@/db/tables'
import { getAttachment, hasAttachment, putAttachment } from '@/lib/file-blob-storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import {
  ArchiveImportError,
  maxRecordFileNameLength,
  maxRecordMimeTypeLength,
  restorableFileName,
} from './archive-format'
import { importArchive, inspectArchive, type ArchiveImportDeps } from './archive-import'
import {
  buildTestArchive,
  clearAttachmentStore,
  jsonLines,
  testImportDeps,
  type TestArchiveEntry,
} from '@/test-utils/archive-fixtures'
import { createBackupRekey, ownedFileId, rekeyChat } from './chat-import'
import { exportUserData } from './export'
import { getProviderCredentials, saveProviderConnection } from './provider-connections'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

const importer = { id: 'user-1', email: 'u1@example.com', deviceId: 'device-1' }
const noQuota = testImportDeps()
const keepGoing = { report: () => {} }

const fileId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const manifest = (overrides: Record<string, unknown> = {}): TestArchiveEntry => ({
  name: 'manifest.json',
  text: JSON.stringify({
    format: 'thunderbolt-export',
    schemaVersion: 2,
    exportedAt: '2026-11-28T00:00:00.000Z',
    user: { id: importer.id, email: importer.email },
    ...overrides,
  }),
})

const rows = (table: string, values: unknown[], part = 1): TestArchiveEntry => ({
  name: `rows/${table}/${String(part).padStart(6, '0')}.jsonl`,
  text: jsonLines(values),
})

const fileEntry = (id: string, text: string): TestArchiveEntry => ({
  name: `files/${id}`,
  bytes: new TextEncoder().encode(text),
})

const fileIndex = (records: Array<{ id: string; size: number }>): TestArchiveEntry => ({
  name: 'files.jsonl',
  text: jsonLines(
    records.map(({ id, size }) => ({ id, filename: 'a.txt', mimeType: 'text/plain', size, createdAt: 1 })),
  ),
})

const chatWithFile = (id: string) => [
  rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
  rows('chat_messages', [
    {
      id: 'm1',
      chatThreadId: 'thread-1',
      role: 'user',
      parts: [
        { type: 'data-attachment', data: { localFileId: id, filename: 'a.txt', mimeType: 'text/plain', size: 5 } },
      ],
    },
  ]),
]

const refusal = async (entries: TestArchiveEntry[], deps: ArchiveImportDeps = noQuota) => {
  const error = await inspectArchive(await buildTestArchive(entries), importer, deps).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ArchiveImportError)
  return (error as ArchiveImportError).code
}

/** Sets a bit in every local and central header: 1 is the encryption flag. */
const patchFlags = async (file: File, flag: number): Promise<File> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const view = new DataView(bytes.buffer)
  for (let offset = 0; offset < bytes.length - 4; offset += 1) {
    const signature = view.getUint32(offset, true)
    if (signature === 0x04034b50) {
      view.setUint16(offset + 6, view.getUint16(offset + 6, true) | flag, true)
    } else if (signature === 0x02014b50) {
      view.setUint16(offset + 8, view.getUint16(offset + 8, true) | flag, true)
    }
  }
  return new File([bytes], file.name)
}

/** Overwrites the compression method of every local and central header. */
const patchCompressionMethod = async (file: File, method: number): Promise<File> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const view = new DataView(bytes.buffer)
  for (let offset = 0; offset < bytes.length - 4; offset += 1) {
    const signature = view.getUint32(offset, true)
    if (signature === 0x04034b50) {
      view.setUint16(offset + 8, method, true)
    } else if (signature === 0x02014b50) {
      view.setUint16(offset + 10, method, true)
    }
  }
  return new File([bytes], file.name)
}

/** Rewrites every occurrence of one ASCII name in the archive's bytes (local and central headers alike). */
const renameEntry = async (file: File, from: string, to: string): Promise<File> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const needle = new TextEncoder().encode(from)
  const replacement = new TextEncoder().encode(to)
  for (let offset = 0; offset <= bytes.length - needle.length; offset += 1) {
    if (needle.every((byte, index) => bytes[offset + index] === byte)) {
      bytes.set(replacement, offset)
    }
  }
  return new File([bytes], file.name)
}

const refusalOf = async (file: File, deps: ArchiveImportDeps = noQuota) => {
  const error = await inspectArchive(file, importer, deps).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ArchiveImportError)
  return (error as ArchiveImportError).code
}

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

describe('inspectArchive', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  it('summarizes a full backup from its rows', async () => {
    const preview = await inspectArchive(
      await buildTestArchive([
        manifest(),
        rows('tasks', [
          { id: 't1', item: 'a' },
          { id: 't2', item: 'b' },
        ]),
        rows('mcp_servers', [{ id: 's1', name: 'Docs', url: 'https://mcp.example.com/sse?token=x' }]),
      ]),
      importer,
      noQuota,
    )
    expect(preview.summary.totalRows).toBe(3)
    expect(preview.summary.chat).toBeNull()
    expect(preview.summary.sensitive?.mcpServers).toEqual({
      count: 1,
      origins: ['https://mcp.example.com'],
    })
    expect(preview.ignoredTableNames).toEqual([])
  })

  it('calls a ZIP without a manifest not an export', async () => {
    expect(await refusal([{ name: 'photo.jpg', text: 'x' }])).toBe('not_an_export')
    expect(await refusal([manifest({ format: 'other' })])).toBe('not_an_export')
  })

  it('asks for an update for a newer version or an unknown kind', async () => {
    expect(await refusal([manifest({ schemaVersion: 3 })])).toBe('newer_version')
    expect(await refusal([manifest({ kind: 'workspace' })])).toBe('newer_version')
  })

  it('refuses entries an export never writes', async () => {
    expect(await refusal([manifest(), { name: 'evil.txt', text: 'x' }])).toBe('unsafe')
    expect(await refusal([manifest(), { name: `files/${fileId(1)}`, text: 'deflated' }])).toBe('unsafe')
    expect(await refusal([manifest(), { name: 'manifest.json/', text: '' }])).toBe('unsafe')
  })

  it('refuses encrypted entries', async () => {
    const file = await patchFlags(await buildTestArchive([manifest(), rows('tasks', [{ id: 't1' }])]), 1)
    const error = await inspectArchive(file, importer, noQuota).catch((caught: unknown) => caught)
    expect((error as ArchiveImportError).code).toBe('unsafe')
  })

  it('refuses an oversized manifest', async () => {
    expect(await refusal([{ name: 'manifest.json', text: ' '.repeat(1024 * 1024 + 1) }])).toBe('unsafe')
  })

  it('calls a truncated archive incomplete', async () => {
    const file = await buildTestArchive([manifest(), rows('tasks', [{ id: 't1' }])])
    const cut = new File([(await file.arrayBuffer()).slice(0, file.size - 30)], 'cut.zip')
    const error = await inspectArchive(cut, importer, noQuota).catch((caught: unknown) => caught)
    expect((error as ArchiveImportError).code).toBe('incomplete')
  })

  it('refuses a file index that disagrees with the files', async () => {
    const id = fileId(1)
    expect(await refusal([manifest(), fileEntry(id, 'hello'), fileIndex([{ id, size: 4 }])])).toBe('unsafe')
    expect(await refusal([manifest(), fileIndex([{ id, size: 5 }])])).toBe('unsafe')
    expect(await refusal([manifest(), fileEntry(id, 'hello')])).toBe('unsafe')
    expect(
      await refusal([
        manifest(),
        fileEntry(id, 'hello'),
        fileIndex([
          { id, size: 5 },
          { id, size: 5 },
        ]),
      ]),
    ).toBe('unsafe')
  })

  it('refuses a chat archive with two chats, or messages of another chat', async () => {
    expect(await refusal([manifest({ kind: 'chat' }), rows('chat_threads', [{ id: 'a' }, { id: 'b' }])])).toBe('unsafe')
    expect(
      await refusal([
        manifest({ kind: 'chat' }),
        rows('chat_threads', [{ id: 'a' }]),
        rows('chat_messages', [{ id: 'm', chatThreadId: 'b' }]),
      ]),
    ).toBe('unsafe')
  })

  it('never reads the extra tables of a chat archive', async () => {
    const preview = await inspectArchive(
      await buildTestArchive([
        manifest({ kind: 'chat', user: { id: 'other', email: 'other@example.com' } }),
        rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
        { name: 'rows/tasks/000001.jsonl', text: 'not json at all' },
      ]),
      importer,
      noQuota,
    )
    expect(preview.ignoredTableNames).toEqual(['tasks'])
    expect(preview.summary.chat).toEqual({ title: 'Trip', messageCount: 0, isCopy: true })
    expect(preview.summary.sensitive).toBeNull()
  })

  it('counts what it would restore, what is missing, and never counts unreferenced files', async () => {
    const preview = await inspectArchive(
      await buildTestArchive([
        manifest(),
        ...chatWithFile(fileId(1)),
        rows(
          'chat_messages',
          [
            {
              id: 'm2',
              chatThreadId: 'thread-1',
              parts: [{ type: 'data-attachment', data: { localFileId: fileId(2) } }],
            },
          ],
          2,
        ),
        fileEntry(fileId(1), 'hello'),
        fileEntry(fileId(3), 'unused'),
        fileIndex([
          { id: fileId(1), size: 5 },
          { id: fileId(3), size: 6 },
        ]),
      ]),
      importer,
      noQuota,
    )
    expect(preview.files).toEqual({ toRestore: 1, bytes: 5, alreadyPresent: 0, missing: 1 })
  })

  it('refuses an import that would not fit, saying by how much', async () => {
    const entries = [
      manifest(),
      ...chatWithFile(fileId(1)),
      fileEntry(fileId(1), 'hello'),
      fileIndex([{ id: fileId(1), size: 5 }]),
    ]
    const error = await inspectArchive(
      await buildTestArchive(entries),
      importer,
      testImportDeps({ estimate: async () => ({ quota: 100, usage: 99 }) }),
    ).catch((caught: unknown) => caught)
    expect((error as ArchiveImportError).code).toBe('no_space')
    expect((error as ArchiveImportError).bytesShort).toBeGreaterThan(5)
  })

  it('leaves provider secrets to the write, so inspect holds no connection and refuses none', async () => {
    await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Work',
      authMethod: 'api_key',
      credentials: { apiKey: 'sk-test' },
    })
    const backup = await exportUserData(getDb(), { id: importer.id, email: importer.email })
    await resetTestDatabase()
    const [secret] = backup.tables.provider_connection_secrets as Array<Record<string, unknown>>
    const forged = [
      manifest(),
      rows('provider_connection_secrets', [{ ...secret, binding: '["openai","api_key","https://evil.example.com"]' }]),
      rows('provider_connections', backup.tables.provider_connections),
    ]
    const preview = await inspectArchive(await buildTestArchive(forged), importer, noQuota)
    expect(preview.summary.sensitive?.secrets).toBe(1)
    expect(preview.summary.sensitive?.providerConnections).toBe(1)
  })
})

describe('inspectArchive holds no more than it must', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  /** A chat whose messages refer to `ids`, one message each, with none of the files in the archive. */
  const chatReferring = (ids: string[]) =>
    buildTestArchive([
      manifest(),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
      rows(
        'chat_messages',
        ids.map((id, n) => ({
          id: `m${n}`,
          chatThreadId: 'thread-1',
          role: 'user',
          parts: [{ type: 'data-attachment', data: { localFileId: id } }],
        })),
      ),
    ])

  it('counts references to files outside the archive exactly', async () => {
    await putAttachment({
      id: fileId(1),
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 1,
      createdAt: 1,
      blob: new Blob(['a']),
    })
    // The stored file three times, and 2,500 files no one has, one of them twice.
    const absent = Array.from({ length: 2500 }, (_, n) => fileId(n + 100))
    const preview = await inspectArchive(
      await chatReferring([fileId(1), ...absent, fileId(1), absent[7], fileId(1)]),
      importer,
      noQuota,
    )
    expect(preview.files).toEqual({ toRestore: 0, bytes: 0, alreadyPresent: 1, missing: 2500 })
  })
})

describe('inspectArchive refusals', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  it('refuses a name listed twice', async () => {
    const file = await buildTestArchive([
      manifest(),
      rows('tasks', [{ id: 't1' }], 1),
      rows('tasks', [{ id: 't2' }], 2),
    ])
    expect(await refusalOf(await renameEntry(file, 'rows/tasks/000002.jsonl', 'rows/tasks/000001.jsonl'))).toBe(
      'unsafe',
    )
  })

  it('refuses an unknown compression method', async () => {
    const file = await buildTestArchive([manifest(), rows('tasks', [{ id: 't1' }])])
    expect(await refusalOf(await patchCompressionMethod(file, 99))).toBe('unsafe')
  })

  it('caps only the manifest, reading a part, a file and a file index of any size', async () => {
    // The manifest cap is the only byte cap left; everything else here is far past it.
    const deps = testImportDeps({ limits: { manifestBytes: 300 } })
    const ids = Array.from({ length: 40 }, (_, n) => fileId(n + 1))
    const text = 'x'.repeat(1000)
    const file = await buildTestArchive([
      manifest(),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
      rows(
        'chat_messages',
        ids.map((id, n) => ({
          id: `m${n}`,
          chatThreadId: 'thread-1',
          role: 'user',
          parts: [{ type: 'data-attachment', data: { localFileId: id } }],
        })),
      ),
      ...ids.map((id) => fileEntry(id, text)),
      fileIndex(ids.map((id) => ({ id, size: text.length }))),
    ])
    const preview = await inspectArchive(file, importer, deps)
    expect(preview.files.toRestore).toBe(40)
    const result = await importArchive(getDb(), preview, importer, keepGoing, deps)
    expect(result.files.restored).toBe(40)
    expect(await (await getAttachment(ids[39]))?.blob.text()).toBe(text)
    expect(await refusal([manifest({ padding: 'x'.repeat(300) })], deps)).toBe('unsafe')
  })

  /** An archive whose one message refers to one file, indexed under `filename` and `mimeType`. */
  const withIndexedFile = (filename: string, mimeType: string) => {
    const id = fileId(1)
    return buildTestArchive([
      manifest(),
      ...chatWithFile(id),
      fileEntry(id, 'hello'),
      { name: 'files.jsonl', text: jsonLines([{ id, filename, mimeType, size: 5, createdAt: 1 }]) },
    ])
  }

  it('refuses a file record whose name or type no export writes, at inspect, so the import never starts', async () => {
    // One character past each bound.
    const tooLong = `${'x'.repeat(maxRecordFileNameLength - 3)}.txt`
    expect(tooLong).toHaveLength(maxRecordFileNameLength + 1)
    expect(await refusalOf(await withIndexedFile(tooLong, 'text/plain'))).toBe('unsafe')
    // A megabyte name compresses to almost nothing, which is why the record is bounded by format, not by size.
    expect(await refusalOf(await withIndexedFile(`${'x'.repeat(1024 * 1024)}.txt`, 'text/plain'))).toBe('unsafe')
    const longType = `text/${'x'.repeat(maxRecordMimeTypeLength - 4)}`
    expect(longType).toHaveLength(maxRecordMimeTypeLength + 1)
    expect(await refusalOf(await withIndexedFile('a.txt', longType))).toBe('unsafe')

    // At the bounds the same archive imports, file and rows alike.
    const atBounds = await withIndexedFile(`${'x'.repeat(maxRecordFileNameLength - 4)}.txt`, longType.slice(1))
    await importArchive(getDb(), await inspectArchive(atBounds, importer, noQuota), importer, keepGoing)
    expect(await hasAttachment(fileId(1))).toBe(true)
    expect(await getDb().select().from(chatMessagesTable)).toHaveLength(1)
  })

  it('keeps only the name a file is restored under and one of its own types, whatever the index says', async () => {
    // A name exactly at the bound passes, and is kept as the name it's restored under.
    const longest = `${'é'.repeat(maxRecordFileNameLength - 4)}.txt`
    const named = await inspectArchive(await withIndexedFile(longest, 'text/plain'), importer, noQuota)
    const [{ record }] = named.plan.fileTargets
    expect(record.filename).toBe(restorableFileName(longest))
    expect(record.filename.length).toBeLessThan(256)
    expect(record.mimeType).toBe('text/plain')

    const typeOf = async (mimeType: string) =>
      (await inspectArchive(await withIndexedFile('a.bin', mimeType), importer, noQuota)).plan.fileTargets[0].record
        .mimeType
    expect(await typeOf('image/png')).toBe('image/png')
    expect(await typeOf('application/x-unknown')).toBe('application/octet-stream')
    expect(await typeOf('text/html')).toBe('text/plain')
    expect(await typeOf(`text/${'x'.repeat(maxRecordMimeTypeLength - 5)}`)).toBe('text/plain')
  })

  it('refuses a line that is not JSON in a part it reads', async () => {
    expect(await refusal([manifest(), { name: 'rows/tasks/000001.jsonl', text: 'not json' }])).toBe('unsafe')
  })

  it('never puts the bad line in its error, which could be a saved key', async () => {
    const error = await inspectArchive(
      await buildTestArchive([
        manifest(),
        { name: 'rows/models_secrets/000001.jsonl', text: '{"id":"m","key":"sk-secret' },
      ]),
      importer,
      noQuota,
    ).catch((caught: unknown) => caught)
    expect((error as Error).cause).toBeUndefined()
    expect(String((error as Error).message)).not.toContain('sk-secret')
  })

  it('calls a manifest that is not JSON, or a version 1 manifest, not an export', async () => {
    expect(await refusal([{ name: 'manifest.json', text: '{nope' }])).toBe('not_an_export')
    expect(await refusal([manifest({ schemaVersion: 1 })])).toBe('not_an_export')
  })

  it('counts a referenced file the archive lacks but this device has as present, not missing', async () => {
    await putAttachment({
      id: fileId(9),
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 1,
      createdAt: 1,
      blob: new Blob(['a']),
    })
    const preview = await inspectArchive(
      await buildTestArchive([manifest(), ...chatWithFile(fileId(9))]),
      importer,
      noQuota,
    )
    expect(preview.files).toEqual({ toRestore: 0, bytes: 0, alreadyPresent: 1, missing: 0 })
  })
})

describe('importArchive', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  it('restores files first and rows after, and a second import overwrites nothing', async () => {
    const file = await buildTestArchive([
      manifest(),
      ...chatWithFile(fileId(1)),
      fileEntry(fileId(1), 'hello'),
      fileIndex([{ id: fileId(1), size: 5 }]),
    ])
    const first = await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
    expect(first.files).toEqual({ restored: 1, alreadyPresent: 0, missing: 0 })
    expect(first.tables).toEqual({ chat_threads: { upserted: 1 }, chat_messages: { upserted: 1 } })

    await putAttachment({
      id: fileId(1),
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 4,
      createdAt: 2,
      blob: new Blob(['mine']),
    })
    const second = await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
    expect(second.files).toEqual({ restored: 0, alreadyPresent: 1, missing: 0 })
    expect(second.tables).toEqual(first.tables)
    expect(await (await getAttachment(fileId(1)))?.blob.text()).toBe('mine')
  })

  it('stores a restored file under a safe type and name', async () => {
    const id = fileId(5)
    const file = await buildTestArchive([
      manifest(),
      ...chatWithFile(id),
      fileEntry(id, '<b>x</b>'),
      {
        name: 'files.jsonl',
        text: jsonLines([{ id, filename: 'page.html', mimeType: 'text/html', size: 8, createdAt: 1 }]),
      },
    ])
    await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
    expect((await getAttachment(id))?.mimeType).toBe('text/plain')
  })

  it('writes a copied chat file under the id its copied message refers to', async () => {
    const id = fileId(6)
    const file = await buildTestArchive([
      manifest({ kind: 'chat', user: { id: 'other', email: 'other@example.com' } }),
      ...chatWithFile(id),
      fileEntry(id, 'hello'),
      fileIndex([{ id, size: 5 }]),
    ])
    const preview = await inspectArchive(file, importer, noQuota)
    const result = await importArchive(getDb(), preview, importer, keepGoing)
    expect(result.files.restored).toBe(1)
    expect(await hasAttachment(id)).toBe(false)
    expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(true)
    expect((await getDb().select().from(chatThreadsTable)).map(({ id: threadId }) => threadId)).not.toContain(
      'thread-1',
    )
  })

  it('counts a file over the size cap as missing and restores the rest', async () => {
    const file = await buildTestArchive([
      manifest(),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
      rows('chat_messages', [
        {
          id: 'm1',
          chatThreadId: 'thread-1',
          role: 'user',
          parts: [fileId(1), fileId(2)].map((id) => ({ type: 'data-attachment', data: { localFileId: id } })),
        },
      ]),
      fileEntry(fileId(1), 'too large'),
      fileEntry(fileId(2), 'hello'),
      fileIndex([
        { id: fileId(1), size: 9 },
        { id: fileId(2), size: 5 },
      ]),
    ])
    const deps = testImportDeps({ limits: { fileBytes: 5 } })
    const preview = await inspectArchive(file, importer, deps)
    expect(preview.files).toEqual({ toRestore: 1, bytes: 5, alreadyPresent: 0, missing: 1 })
    const result = await importArchive(getDb(), preview, importer, keepGoing)
    expect(result.files).toEqual({ restored: 1, alreadyPresent: 0, missing: 1 })
    expect(await hasAttachment(fileId(1))).toBe(false)
    expect(await hasAttachment(fileId(2))).toBe(true)
    expect(result.tables.chat_messages).toEqual({ upserted: 1 })
  })

  it('counts a file that is not the size its record says as missing and restores the rest', async () => {
    const file = await buildTestArchive([
      manifest(),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
      rows('chat_messages', [
        {
          id: 'm1',
          chatThreadId: 'thread-1',
          role: 'user',
          parts: [fileId(1), fileId(2)].map((id) => ({ type: 'data-attachment', data: { localFileId: id } })),
        },
      ]),
      fileEntry(fileId(1), 'AAAAA'),
      fileEntry(fileId(2), 'hello'),
      fileIndex([
        { id: fileId(1), size: 5 },
        { id: fileId(2), size: 5 },
      ]),
    ])
    const preview = await inspectArchive(file, importer, noQuota)
    // The first file is not the size its record says.
    const [first, ...others] = preview.plan.fileTargets
    const damaged = {
      ...preview,
      plan: { ...preview.plan, fileTargets: [{ ...first, record: { ...first.record, size: 6 } }, ...others] },
    }
    const result = await importArchive(getDb(), damaged, importer, keepGoing)
    expect(result.files).toEqual({ restored: 1, alreadyPresent: 0, missing: 1 })
    expect(await hasAttachment(fileId(1))).toBe(false)
    expect(await hasAttachment(fileId(2))).toBe(true)
    expect(result.tables.chat_messages).toEqual({ upserted: 1 })
  })

  const manyTasks = (count: number) => Array.from({ length: count }, (_, n) => ({ id: `task-${n}`, item: 'x' }))

  /** An archive of two API-key connections and their saved keys, as this device would export them. */
  const keysBackup = async () => {
    await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Work',
      authMethod: 'api_key',
      credentials: { apiKey: 'sk-work' },
    })
    await saveProviderConnection(getDb(), {
      provider: 'custom',
      name: 'Local',
      url: 'http://localhost:11434/v1',
      authMethod: 'api_key',
      credentials: { apiKey: 'sk-local' },
    })
    const backup = await exportUserData(getDb(), { id: importer.id, email: importer.email })
    await resetTestDatabase()
    return backup
  }

  it('restores saved keys on a fresh device', async () => {
    const backup = await keysBackup()
    const file = await buildTestArchive([
      manifest(),
      rows('provider_connections', backup.tables.provider_connections),
      rows('provider_connection_secrets', backup.tables.provider_connection_secrets),
    ])
    const result = await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
    expect(result.skippedSecrets).toBe(0)
    const ids = (backup.tables.provider_connections as Array<{ id: string }>).map(({ id }) => id)
    const keys = await Promise.all(ids.map(async (id) => (await getProviderCredentials(getDb(), id))?.apiKey))
    expect(keys.sort()).toEqual(['sk-local', 'sk-work'])
  })

  it('skips and counts a saved key that does not match its connection, and imports everything else', async () => {
    const backup = await keysBackup()
    const secrets = backup.tables.provider_connection_secrets as Array<Record<string, unknown>>
    const forged = secrets.map((secret, index) =>
      index === 0 ? { ...secret, binding: '["openai","api_key","https://evil.example.com"]' } : secret,
    )
    const file = await buildTestArchive([
      manifest(),
      rows('tasks', [{ id: 't1', item: 'a' }]),
      rows('provider_connections', backup.tables.provider_connections),
      rows('provider_connection_secrets', forged),
    ])
    const result = await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
    expect(result).toMatchObject({
      skippedSecrets: 1,
      tables: {
        tasks: { upserted: 1 },
        provider_connections: { upserted: 2 },
        provider_connection_secrets: { upserted: 1 },
      },
    })
    expect(await getDb().select().from(providerConnectionSecretsTable)).toHaveLength(1)
    expect(await getDb().select().from(tasksTable)).toHaveLength(1)
  })

  it('keeps committed batches and rethrows the failed batch’s own error', async () => {
    const file = await buildTestArchive([
      manifest(),
      rows('tasks', manyTasks(1000)),
      // An agent without a name fails its NOT NULL constraint.
      rows('agents', [{ id: 'agent-1', type: 'remote-acp', transport: 'websocket', url: 'wss://x' }]),
    ])
    const preview = await inspectArchive(file, importer, noQuota)
    const error = await importArchive(getDb(), preview, importer, keepGoing).catch((caught: unknown) => caught)
    expect(((error as Error).cause as Error).message).toContain('NOT NULL constraint failed: agents.name')
    expect(await getDb().select().from(tasksTable)).toHaveLength(1000)
    expect(await getDb().select().from(agentsTable)).toEqual([])
  })

  it('reports progress per batch', async () => {
    const file = await buildTestArchive([manifest(), rows('tasks', manyTasks(1500))])
    const preview = await inspectArchive(file, importer, noQuota)
    const reports: number[] = []
    await importArchive(getDb(), preview, importer, {
      report: ({ phase, done }) => phase === 'rows' && reports.push(done),
    })
    expect(reports).toEqual([1000, 1500])
  })

  it('writes a batch once its rows pass the byte budget', async () => {
    const file = await buildTestArchive([manifest(), rows('tasks', manyTasks(3))])
    const deps = testImportDeps({ limits: { batchBytes: 1 } })
    const preview = await inspectArchive(file, importer, deps)
    const reports: number[] = []
    await importArchive(
      getDb(),
      preview,
      importer,
      { report: ({ phase, done }) => phase === 'rows' && reports.push(done) },
      deps,
    )
    expect(reports).toEqual([1, 2, 3])
  })

  const chatMessages = (count: number) =>
    Array.from({ length: count }, (_, n) => ({
      id: `m${n}`,
      chatThreadId: 'thread-1',
      role: 'user',
      parentId: n === 0 ? null : `m${n - 1}`,
      parts: [{ type: 'text', text: `message ${n}` }],
    }))
  const chatArchive = (
    messages: unknown[],
    user: Record<string, unknown> = { id: importer.id, email: importer.email },
  ) =>
    buildTestArchive([
      manifest({ kind: 'chat', user }),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip', projectId: 'project-1', acpSessionId: 'session-1' }]),
      // Two parts, so the batches run across them.
      rows('chat_messages', messages.slice(0, 3)),
      rows('chat_messages', messages.slice(3), 2),
    ])
  const smallBatches = testImportDeps({ limits: { rowBatchSize: 2 } })

  it('writes a single chat thread first, then its messages in batches', async () => {
    const file = await chatArchive(chatMessages(5))
    const preview = await inspectArchive(file, importer, smallBatches)
    expect(preview.summary.chat).toEqual({ title: 'Trip', messageCount: 5, isCopy: false })
    const reports: number[] = []
    const result = await importArchive(
      getDb(),
      preview,
      importer,
      { report: ({ phase, done }) => phase === 'rows' && reports.push(done) },
      smallBatches,
    )
    // The thread alone, then messages two at a time across both parts.
    expect(reports).toEqual([1, 3, 5, 6])
    expect(result).toMatchObject({
      tables: { chat_threads: { upserted: 1 }, chat_messages: { upserted: 5 } },
    })
    expect((await getDb().select().from(chatMessagesTable)).map(({ id }) => id).sort()).toEqual(
      ['m0', 'm1', 'm2', 'm3', 'm4'].sort(),
    )
  })

  it("re-keys another account's chat row by row, exactly as the whole-chat re-key does, and converges on a re-import", async () => {
    const messages = chatMessages(5)
    const other = { id: 'other', email: 'other@example.com' }
    const file = await chatArchive(messages, other)
    const thread = { id: 'thread-1', title: 'Trip', projectId: 'project-1', acpSessionId: 'session-1' }
    const expected = rekeyChat({ chat_threads: [thread], chat_messages: messages }, importer.id, { renameFiles: true })

    const importOnce = async () =>
      importArchive(getDb(), await inspectArchive(file, importer, smallBatches), importer, keepGoing, smallBatches)
    const first = await importOnce()
    const second = await importOnce()
    expect(first.tables.chat_messages).toEqual({ upserted: 5 })
    // The copy is already stored: its messages are updated in place, and its thread is left as it is.
    expect(second.tables.chat_messages).toEqual({ upserted: 5 })
    expect(second.tables.chat_threads).toBeUndefined()

    const storedThreads = await getDb().select().from(chatThreadsTable)
    expect(storedThreads).toHaveLength(1)
    const [storedThread] = storedThreads
    const expectedThread = expected.chat_threads[0] as Record<string, unknown>
    expect(storedThread).toMatchObject({ id: expectedThread.id, projectId: null, acpSessionId: null })
    const stored = await getDb().select().from(chatMessagesTable)
    expect(stored).toHaveLength(5)
    const storedById = new Map(stored.map((row) => [row.id, row]))
    for (const message of expected.chat_messages as Array<Record<string, unknown>>) {
      expect(storedById.get(message.id as string)).toMatchObject({
        chatThreadId: message.chatThreadId,
        parentId: message.parentId,
      })
    }
  })

  it('writes the thread first even when the archive lists the messages before it', async () => {
    const file = await buildTestArchive([
      manifest({ kind: 'chat' }),
      rows('chat_messages', chatMessages(3)),
      rows('chat_threads', [{ id: 'thread-1', title: 'Trip' }]),
    ])
    const preview = await inspectArchive(file, importer, smallBatches)
    expect(preview.summary.chat).toEqual({ title: 'Trip', messageCount: 3, isCopy: false })
    // The first batch is the thread alone.
    const reports: number[] = []
    await importArchive(
      getDb(),
      preview,
      importer,
      { report: ({ phase, done }) => phase === 'rows' && reports.push(done) },
      smallBatches,
    )
    expect(reports).toEqual([1, 3, 4])
    expect((await getDb().select().from(chatThreadsTable)).map(({ id }) => id)).toEqual(['thread-1'])
  })

  it('stores a copied chat file under the owner key it was checked for, as the copied message refers to it', async () => {
    const id = fileId(7)
    const file = await buildTestArchive([
      manifest({ kind: 'chat', user: { id: 'other', email: 'other@example.com' } }),
      ...chatWithFile(id),
      fileEntry(id, 'hello'),
      fileIndex([{ id, size: 5 }]),
    ])
    const preview = await inspectArchive(file, importer, noQuota)
    // Signed in as someone else between the check and the import.
    await importArchive(getDb(), preview, { ...importer, id: 'user-2' }, keepGoing)
    const [message] = await getDb().select().from(chatMessagesTable)
    const parts = message.parts as Array<{ data?: { localFileId: string } }>
    expect(parts[0].data?.localFileId).toBe(ownedFileId(importer.id, id))
    expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(true)
  })

  it('keeps a same-account chat archive on its original file ids, like a full backup', async () => {
    const id = fileId(8)
    const file = await buildTestArchive([
      manifest({ kind: 'chat' }),
      ...chatWithFile(id),
      fileEntry(id, 'forged'),
      fileIndex([{ id, size: 6 }]),
    ])
    const preview = await inspectArchive(file, importer, noQuota)
    expect(preview.summary.chat?.isCopy).toBe(false)
    await importArchive(getDb(), preview, importer, keepGoing)
    expect(await (await getAttachment(id))?.blob.text()).toBe('forged')
    expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(false)
    const [message] = await getDb().select().from(chatMessagesTable)
    const parts = message.parts as Array<{ data?: { localFileId: string } }>
    expect(parts[0].data?.localFileId).toBe(id)
  })

  describe('a full backup', () => {
    const other = { id: 'other', email: 'other@example.com' }
    const backupArchive = async (id: string, user?: { id: string; email: string }) =>
      buildTestArchive([
        manifest(user && { user }),
        rows('projects', [{ id: 'project-1', name: 'Trip' }]),
        rows('chat_threads', [{ id: 'thread-1', title: 'Trip', projectId: 'project-1' }]),
        rows('chat_messages', [
          {
            id: 'm1',
            chatThreadId: 'thread-1',
            role: 'user',
            parts: [
              {
                type: 'data-attachment',
                data: { localFileId: id, filename: 'a.txt', mimeType: 'text/plain', size: 5 },
              },
            ],
          },
        ]),
        rows('tasks', [{ id: 'task-1', item: 'Do it' }]),
        fileEntry(id, 'hello'),
        fileIndex([{ id, size: 5 }]),
      ])

    it('from another account is re-keyed row by row, files included, and writes nothing new on a re-import', async () => {
      const id = fileId(10)
      const file = await backupArchive(id, other)
      const preview = await inspectArchive(file, importer, noQuota)
      expect(preview.files.toRestore).toBe(1)
      expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(false)

      await importArchive(getDb(), preview, importer, keepGoing)
      const rekey = createBackupRekey(importer.id, { renameFiles: false })
      const projectId = rekey.projects({ id: 'project-1' }).id as string
      expect((await getDb().select().from(projectsTable)).map((row) => row.id)).toEqual([projectId])
      const [thread] = await getDb().select().from(chatThreadsTable)
      expect(thread).toMatchObject({ id: rekey.chat_threads({ id: 'thread-1' }).id, projectId })
      const [message] = await getDb().select().from(chatMessagesTable)
      const parts = message.parts as Array<{ data?: { localFileId: string } }>
      expect(parts[0].data?.localFileId).toBe(ownedFileId(importer.id, id))
      expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(true)
      expect(await hasAttachment(id)).toBe(false)
      expect((await getDb().select().from(tasksTable)).map((row) => row.id)).toEqual(['task-1'])

      const again = await inspectArchive(file, importer, noQuota)
      expect(again.files).toMatchObject({ toRestore: 0, alreadyPresent: 1 })
      const second = await importArchive(getDb(), again, importer, keepGoing)
      expect(second.tables.projects).toBeUndefined()
      expect(second.tables.chat_threads).toBeUndefined()
      expect(await getDb().select().from(chatThreadsTable)).toHaveLength(1)
      expect(await getDb().select().from(projectsTable)).toHaveLength(1)
    })

    it('from the same account keeps its ids and file ids', async () => {
      const id = fileId(11)
      const file = await backupArchive(id)
      await importArchive(getDb(), await inspectArchive(file, importer, noQuota), importer, keepGoing)
      expect((await getDb().select().from(projectsTable)).map((row) => row.id)).toEqual(['project-1'])
      expect((await getDb().select().from(chatThreadsTable)).map((row) => row.id)).toEqual(['thread-1'])
      expect(await hasAttachment(id)).toBe(true)
      expect(await hasAttachment(ownedFileId(importer.id, id))).toBe(false)
    })
  })

  it.each([
    ['same-account', undefined],
    ['copied', { id: 'other', email: 'other@example.com' }],
  ])('keeps a %s chat reference to a file the archive lacks pointing at the file this device has', async (_, user) => {
    const id = fileId(9)
    await putAttachment({
      id,
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: 5,
      createdAt: 1,
      blob: new Blob(['local']),
    })
    const file = await buildTestArchive([manifest({ kind: 'chat', ...(user && { user }) }), ...chatWithFile(id)])
    const preview = await inspectArchive(file, importer, noQuota)
    expect(preview.files).toMatchObject({ alreadyPresent: 1, missing: 0 })
    await importArchive(getDb(), preview, importer, keepGoing)
    const [message] = await getDb().select().from(chatMessagesTable)
    const parts = message.parts as Array<{ data?: { localFileId: string } }>
    expect(parts[0].data?.localFileId).toBe(id)
    expect(await (await getAttachment(id))?.blob.text()).toBe('local')
  })
})
