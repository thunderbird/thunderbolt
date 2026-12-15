/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { openZip } from '@/lib/zip'
import { buildTestArchive } from '@/test-utils/archive-fixtures'
import { describe, expect, it } from 'bun:test'
import { chatGptImportAdapter } from './chatgpt'
import { docxMime } from '@/files/transformers'
import { createZipFileSource } from './files'
import { createConversationImport, withoutMissingFiles } from './index'
import type { ImportedAttachment, ParsedConversations } from './types'

const attachment = (sourceId: string, filename: string | null = null, mimeType: string | null = null) => ({
  sourceId,
  filename,
  mimeType,
})

const sourceFor = async (entries: { name: string; size: number }[], maxFileBytes?: number) => {
  const zip = await openZip(
    await buildTestArchive(entries.map(({ name, size }) => ({ name, bytes: new Uint8Array(size) }))),
  )
  await zip.close()
  return createZipFileSource(zip.entries, chatGptImportAdapter, maxFileBytes)
}

describe('createZipFileSource', () => {
  it('matches attachments to entries by id, naming them as the user saw them', async () => {
    const source = await sourceFor([
      { name: 'file-Report9-Q3 report.pdf', size: 10 },
      { name: 'dalle-generations/file-Cat1-0d9c2f.webp', size: 20 },
      { name: 'user-1/file_00ab12.png', size: 30 },
    ])
    expect(source(attachment('file-Report9', 'docs/final.pdf', 'application/pdf'))).toEqual({
      entryName: 'file-Report9-Q3 report.pdf',
      filename: 'final.pdf',
      mimeType: 'application/pdf',
      size: 10,
    })
    expect(source(attachment('file-Cat1'))).toMatchObject({ filename: '0d9c2f.webp', mimeType: 'image/webp' })
    expect(source(attachment('file_00ab12'))).toMatchObject({ filename: 'file_00ab12.png', mimeType: 'image/png' })
    expect(source(attachment('file-Missing'))).toBeNull()
  })

  it('makes names from the export safe to store and show', async () => {
    const source = await sourceFor([
      { name: 'file-Spoof1-x.pdf', size: 5 },
      { name: 'file-Long1-x.pdf', size: 5 },
      { name: 'file-Entry1-in\u0007voice.pdf', size: 5 },
    ])
    expect(source(attachment('file-Spoof1', 'inv‮fdp.exe\u0000.pdf'))?.filename).toBe('inv fdp.exe.pdf')
    const long = source(attachment('file-Long1', `${'a'.repeat(400)}.pdf`))?.filename ?? ''
    expect(long.length).toBeLessThanOrEqual(255)
    expect(long.endsWith('.pdf')).toBe(true)
    expect(source(attachment('file-Entry1'))?.filename).toBe('in voice.pdf')
  })

  it('takes the type from the extension when the declared one is not storable, and refuses what the app cannot store', async () => {
    const source = await sourceFor(
      [
        { name: 'file-Jpg-photo.JPG', size: 5 },
        { name: 'file-Zip-archive.zip', size: 5 },
        { name: 'file-Empty-empty.png', size: 0 },
        { name: 'file-Huge-huge.png', size: 101 },
      ],
      100,
    )
    expect(source(attachment('file-Jpg', null, 'application/octet-stream'))?.mimeType).toBe('image/jpeg')
    expect(source(attachment('file-Zip', null, 'application/zip'))).toBeNull()
    expect(source(attachment('file-Empty'))).toBeNull()
    expect(source(attachment('file-Huge'))).toBeNull()
  })

  it('types undeclared text and Office files the way the composer does', async () => {
    const source = await sourceFor([
      { name: 'file-Notes-notes.md', size: 5 },
      { name: 'file-Data-data.json', size: 5 },
      { name: 'file-Doc-letter.docx', size: 5 },
    ])
    expect(source(attachment('file-Notes'))?.mimeType).toBe('text/plain')
    expect(source(attachment('file-Data'))?.mimeType).toBe('text/plain')
    expect(source(attachment('file-Doc'))?.mimeType).toBe(docxMime)
    expect(source(attachment('file-Data', null, 'application/json'))?.mimeType).toBe('application/json')
  })
})

describe('createConversationImport with files', () => {
  const parsed = (messages: { text: string; attachments: ImportedAttachment[] }[][]): ParsedConversations => ({
    conversations: messages.map((list, index) => ({
      title: `Chat ${index}`,
      timestamp: 1_700_000_000_000,
      messages: list.map((message) => ({ role: 'user' as const, timestamp: null, ...message })),
    })),
    stats: {
      inputConversations: messages.length,
      importedConversations: messages.length,
      importedMessages: messages.flat().length,
      omittedMessages: 0,
      omittedContentParts: 0,
      unselectedNodes: 0,
    },
  })

  it('stores each file once under a fresh id and refers to it from every message that shows it', async () => {
    const source = await sourceFor([{ name: 'file-Cat1-cat.png', size: 7 }])
    const result = createConversationImport(
      chatGptImportAdapter,
      parsed([
        [
          { text: 'Look', attachments: [attachment('file-Cat1'), attachment('file-Gone')] },
          { text: 'Again', attachments: [attachment('file-Cat1'), attachment('file-Gone')] },
        ],
      ]),
      new Date('2026-01-01'),
      source,
    )
    expect(result.targets).toHaveLength(1)
    const [target] = result.targets
    expect(result.files).toEqual({ imported: 1, bytes: 7, omitted: 1 })
    expect(result.payload.tables.chat_messages.map((message) => message.parts)).toEqual([
      [
        { type: 'text', text: 'Look' },
        { type: 'data-attachment', data: { localFileId: target!.id, filename: 'cat.png', mimeType: 'image/png' } },
      ],
      [
        { type: 'text', text: 'Again' },
        { type: 'data-attachment', data: { localFileId: target!.id, filename: 'cat.png', mimeType: 'image/png' } },
      ],
    ])
  })

  it('skips a message left with nothing to show, and a conversation left with no messages', () => {
    const result = createConversationImport(
      chatGptImportAdapter,
      parsed([[{ text: '', attachments: [attachment('file-Gone')] }], [{ text: 'Kept', attachments: [] }]]),
    )
    expect(result.payload.tables.chat_threads.map((thread) => thread.title)).toEqual(['Chat 1'])
    expect(result.stats).toMatchObject({ importedConversations: 1, importedMessages: 1, omittedMessages: 1 })
    expect(result.files).toEqual({ imported: 0, bytes: 0, omitted: 1 })
  })
})

describe('withoutMissingFiles', () => {
  it('drops the parts of unstored files, relinks past messages left empty, and drops chats left empty', async () => {
    const source = await sourceFor([
      { name: 'file-Kept-kept.png', size: 1 },
      { name: 'file-Lost-lost.png', size: 1 },
      { name: 'file-Solo-solo.png', size: 1 },
    ])
    const user = (text: string, attachments: ImportedAttachment[]) => ({
      role: 'user' as const,
      text,
      attachments,
      timestamp: null,
    })
    const { payload, targets } = createConversationImport(
      chatGptImportAdapter,
      {
        conversations: [
          {
            title: 'Mixed',
            timestamp: 1_700_000_000_000,
            messages: [
              user('First', [attachment('file-Kept'), attachment('file-Lost')]),
              user('', [attachment('file-Lost')]),
              user('Last', []),
            ],
          },
          { title: 'Only lost', timestamp: 1_700_000_000_000, messages: [user('', [attachment('file-Solo')])] },
        ],
        stats: {
          inputConversations: 2,
          importedConversations: 2,
          importedMessages: 4,
          omittedMessages: 0,
          omittedContentParts: 0,
          unselectedNodes: 0,
        },
      },
      new Date('2026-01-01'),
      source,
    )
    const idOf = (sourceName: string) => targets.find((target) => target.entryName.includes(sourceName))!.id
    const result = withoutMissingFiles(payload, new Set([idOf('Lost'), idOf('Solo')]))
    const [first, last] = result.tables.chat_messages
    expect(result.tables.chat_threads.map((thread) => thread.title)).toEqual(['Mixed'])
    expect(result.tables.chat_messages).toHaveLength(2)
    expect(first?.parts).toEqual([
      { type: 'text', text: 'First' },
      expect.objectContaining({ data: expect.objectContaining({ localFileId: idOf('Kept') }) }),
    ])
    expect(last?.parentId).toBe(first?.id)
    expect(withoutMissingFiles(payload, new Set())).toBe(payload)
  })
})
