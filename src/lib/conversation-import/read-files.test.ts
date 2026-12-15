/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ArchiveImportError } from '@/dal/archive-format'
import { buildTestArchive } from '@/test-utils/archive-fixtures'
import { openZip, readEntryText, ZipStructureError } from '@/lib/zip'
import { describe, expect, it } from 'bun:test'
import { readConversationArchive, readImportSelection } from './read-files'
import type { ConversationImportAdapter } from './types'

const conversation = (id = 'one', title = 'ZIP conversation') => ({
  id,
  title,
  current_node: 'user',
  mapping: {
    user: {
      parent: null,
      message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Hello 🌍 日本語'] } },
    },
  },
})
const json = (id = 'one', title?: string) => JSON.stringify([conversation(id, title)])

describe('conversation import files', () => {
  it('reads a ChatGPT ZIP by signature regardless of its filename and preserves Unicode', async () => {
    const file = await buildTestArchive([{ name: 'conversations.json', text: json() }])
    const picked = await readImportSelection([new File([file], 'download.bin')])
    expect(picked.source).toBe('conversations')
    if (picked.source === 'conversations') {
      expect(picked.conversations.stats.importedMessages).toBe(1)
      expect(picked.summary).toMatchObject({ chat: null, accountMismatch: false, exportedAtLabel: null })
      expect(picked.payload).toMatchObject({ tables: { chat_messages: [{ content: 'Hello 🌍 日本語' }] } })
    }
  })

  it('reads nested split files in numeric order and leaves unrelated entries unread', async () => {
    const file = await buildTestArchive([
      { name: 'export/conversations-10.json', text: json('ten', 'Ten') },
      { name: 'export/conversations-2.json', text: json('two', 'Two') },
      { name: '__MACOSX/conversations.json', text: 'not json' },
      { name: 'user.json', text: 'not json' },
      { name: 'chat.html', text: '<html>not imported</html>' },
      { name: 'attachments/image.bin', bytes: new Uint8Array(300_000) },
    ])
    const result = await readConversationArchive(file, undefined, 10_000)
    expect(result?.payload.tables.chat_threads.map((thread) => thread.title)).toEqual(['Two', 'Ten'])
  })

  it('limits the combined decompressed JSON, even for tiny compressed archives', async () => {
    const file = await buildTestArchive([
      { name: 'conversations-1.json', text: json('one') },
      { name: 'conversations-2.json', text: json('two') },
    ])
    await expect(
      readConversationArchive(file, undefined, new TextEncoder().encode(json()).length + 10),
    ).rejects.toThrow('200 MB')
  })

  it('bounds actual decompression when the entry reports a false size', async () => {
    const file = await buildTestArchive([{ name: 'conversations.json', text: 'x'.repeat(100_000) }])
    const archive = await openZip(file)
    try {
      const entry = archive.entries[0]!
      entry.uncompressedSize = 0
      await expect(readEntryText(entry, 1_000)).rejects.toBeInstanceOf(ZipStructureError)
    } finally {
      await archive.close()
    }
  })

  it('rejects invalid UTF-8 and CRC corruption in selected entries', async () => {
    const invalidUtf8 = await buildTestArchive([{ name: 'conversations.json', bytes: new Uint8Array([0xff]) }])
    await expect(readConversationArchive(invalidUtf8)).rejects.toThrow('damaged')
    const file = await buildTestArchive([{ name: 'conversations.json', bytes: new TextEncoder().encode(json()) }])
    const bytes = new Uint8Array(await file.arrayBuffer())
    const needle = new TextEncoder().encode('Hello')
    const offset = bytes.findIndex((_, index) => needle.every((byte, n) => bytes[index + n] === byte))
    expect(offset).toBeGreaterThan(0)
    bytes[offset] = 'J'.charCodeAt(0)
    await expect(readConversationArchive(new File([bytes], 'corrupt.zip'))).rejects.toThrow('damaged')
  })

  it('rejects unreadable ZIPs, missing conversations and malformed JSON without leaking its content', async () => {
    await expect(readConversationArchive(new File(['not zip'], 'bad.zip'))).rejects.toBeInstanceOf(ArchiveImportError)
    await expect(readConversationArchive(await buildTestArchive([{ name: 'user.json', text: '{}' }]))).rejects.toThrow(
      'No supported conversations',
    )
    const bad = await buildTestArchive([{ name: 'conversations.json', text: '{ secret conversation' }])
    await expect(readConversationArchive(bad)).rejects.toThrow('Could not parse "conversations.json"')
    await expect(readConversationArchive(bad)).rejects.not.toThrow('secret conversation')
    await expect(
      readConversationArchive(await buildTestArchive([{ name: 'conversations.json', text: '[]' }])),
    ).rejects.toThrow('No readable')
  })

  it('leaves native ZIP backups on the existing archive import path', async () => {
    const file = await buildTestArchive([
      { name: 'manifest.json', text: '{}' },
      { name: 'conversations.json', text: 'invalid' },
    ])
    expect(await readImportSelection([file])).toEqual({ source: 'archive', file })
  })

  it('preserves native JSON and split conversation JSON, rejecting mixed selections', async () => {
    const native = { format: 'thunderbolt-export', schemaVersion: 1, tables: {} }
    expect(await readImportSelection([new File([JSON.stringify(native)], 'backup.json')])).toEqual({
      source: 'json',
      payload: native,
    })
    const files = [new File([json('one')], 'one.json'), new File([json('two')], 'two.json')]
    expect(await readImportSelection(files)).toMatchObject({
      source: 'conversations',
      conversations: { stats: { importedConversations: 2 } },
    })
    const zip = await buildTestArchive([{ name: 'conversations.json', text: json() }])
    await expect(readImportSelection([zip, files[0]!])).rejects.toThrow('Choose one ZIP')
    await expect(readImportSelection([files[0]!, files[0]!])).rejects.toThrow('duplicate')
    Object.defineProperty(files[0], 'size', { value: 201 * 1024 * 1024 })
    await expect(readImportSelection(files)).rejects.toThrow('200 MB')
  })

  it('plans the files messages refer to from the ZIP, and counts them as omitted for JSON on its own', async () => {
    const withImage = [
      {
        ...conversation(),
        mapping: {
          user: {
            parent: null,
            message: {
              author: { role: 'user' },
              content: {
                content_type: 'multimodal_text',
                parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-Cat1' }, 'A cat'],
              },
            },
          },
        },
      },
    ]
    const zip = await buildTestArchive([
      { name: 'conversations.json', text: JSON.stringify(withImage) },
      { name: 'file-Cat1-cat.png', bytes: new Uint8Array(12) },
    ])
    const picked = await readImportSelection([zip])
    if (picked.source !== 'conversations') {
      throw new Error('Expected a conversation import')
    }
    expect(picked.conversations.files).toEqual({ imported: 1, bytes: 12, omitted: 0 })
    expect(picked.files?.archive).toBe(zip)
    expect(picked.files?.targets).toEqual([
      expect.objectContaining({ entryName: 'file-Cat1-cat.png', filename: 'cat.png', mimeType: 'image/png', size: 12 }),
    ])
    expect(picked.payload).toMatchObject({
      tables: {
        chat_messages: [{ parts: [{ type: 'text' }, { data: { localFileId: picked.files!.targets[0]!.id } }] }],
      },
    })

    const alone = await readImportSelection([new File([JSON.stringify(withImage)], 'conversations.json')])
    if (alone.source !== 'conversations') {
      throw new Error('Expected a conversation import')
    }
    expect(alone.files).toBeNull()
    expect(alone.conversations.files).toEqual({ imported: 0, bytes: 0, omitted: 1 })
  })

  it('lets future providers identify their own archive entries', async () => {
    const adapter: ConversationImportAdapter = {
      id: 'example',
      label: 'Example',
      acceptsArchiveEntry: (path) => path === 'history.json',
      accepts: (payload) => payload === 'hello',
      parse: () => ({
        conversations: [
          {
            title: 'Example',
            timestamp: null,
            messages: [{ role: 'user', text: 'hello', attachments: [], timestamp: null }],
          },
        ],
        stats: {
          inputConversations: 1,
          importedConversations: 1,
          importedMessages: 1,
          omittedMessages: 0,
          omittedContentParts: 0,
          unselectedNodes: 0,
        },
      }),
    }
    const file = await buildTestArchive([{ name: 'history.json', text: '"hello"' }])
    expect((await readConversationArchive(file, [adapter]))?.source).toBe('Example')
  })
})
