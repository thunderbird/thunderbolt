/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { chatGptImportAdapter } from './chatgpt'
import { createConversationImport, prepareConversationImport, type ConversationImportAdapter } from './index'

type TestMessage = {
  id: string
  author: { role: string }
  create_time: number
  content: { content_type: string; parts: readonly unknown[] }
  channel?: string
  recipient?: string
  metadata?: Record<string, unknown>
}

type TestNode = {
  id: string
  parent: string | null
  children: string[]
  message: TestMessage | null
}

type TestConversation = {
  id: string
  title: string
  create_time: number
  current_node: string
  mapping: Record<string, TestNode>
}

const message = (id: string, role: string, text: string, createTime: number, contentType = 'text') => ({
  id,
  author: { role },
  create_time: createTime,
  content: { content_type: contentType, parts: [text] as unknown[] },
})

const fixtureConversation = (currentNode = 'assistant-active'): TestConversation => ({
  id: 'source-conversation-id',
  title: 'Imported conversation',
  create_time: 1_700_000_000,
  current_node: currentNode,
  mapping: {
    root: { id: 'root', parent: null, children: ['user'], message: null },
    user: {
      id: 'user',
      parent: 'root',
      children: ['assistant-old', 'assistant-active'],
      message: message('user', 'user', 'Question', 1_700_000_001),
    },
    'assistant-old': {
      id: 'assistant-old',
      parent: 'user',
      children: [],
      message: message('assistant-old', 'assistant', 'Other branch', 1_700_000_002),
    },
    'assistant-active': {
      id: 'assistant-active',
      parent: 'user',
      children: [],
      message: message('assistant-active', 'assistant', 'Selected answer', 1_700_000_003),
    },
  },
})

const uuidTimestamp = (id: string): number => Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)

const convert = (payload: unknown) => {
  const result = prepareConversationImport([payload])
  if (!result) {
    throw new Error('Expected a recognized export')
  }
  return result
}

describe('ChatGPT import', () => {
  it('imports the selected branch and preserves titles, text, roles, timestamps and parents', () => {
    const { payload, stats } = convert([fixtureConversation()])
    const [thread] = payload.tables.chat_threads
    const [user, assistant] = payload.tables.chat_messages
    expect(thread?.title).toBe('Imported conversation')
    expect(user).toMatchObject({
      role: 'user',
      content: 'Question',
      parts: [{ type: 'text', text: 'Question' }],
      parentId: null,
      chatThreadId: thread?.id,
    })
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: 'Selected answer',
      parentId: user?.id,
      chatThreadId: thread?.id,
    })
    expect(payload.tables.chat_messages.map(({ id }) => uuidTimestamp(id))).toEqual([
      1_700_000_001_000, 1_700_000_003_000,
    ])
    expect(stats).toEqual({
      inputConversations: 1,
      importedConversations: 1,
      importedMessages: 2,
      omittedMessages: 0,
      omittedContentParts: 0,
      unselectedNodes: 1,
    })
  })

  it('supports wrapped exports and multiple split files', () => {
    const other = { ...fixtureConversation(), id: 'other', title: 'Another chat' }
    const result = prepareConversationImport([[fixtureConversation()], { conversations: [other] }])
    expect(result?.payload.tables.chat_threads.map((thread) => thread.title)).toEqual([
      'Imported conversation',
      'Another chat',
    ])
    expect(result?.stats.importedMessages).toBe(4)
  })

  it('uses the latest leaf when current_node is absent', () => {
    expect(convert([fixtureConversation('')]).payload.tables.chat_messages.at(-1)?.content).toBe('Selected answer')
  })

  it.each([
    { channel: 'analysis' },
    { channel: 'commentary' },
    { recipient: 'python' },
    { metadata: { is_visually_hidden_from_conversation: true } },
    { author: { role: 'tool' } },
    { author: { role: 'system' } },
    { content: { content_type: 'thoughts', parts: ['Hidden reasoning'] } },
  ])('omits hidden and non-conversation messages: %j', (extra) => {
    const conversation = fixtureConversation()
    conversation.mapping['assistant-active'].message = { ...message('a', 'assistant', 'Not visible', 1), ...extra }
    const result = convert([conversation])
    expect(result.payload.tables.chat_messages.map((message) => message.content)).toEqual(['Question'])
    expect(result.stats.omittedMessages).toBe(1)
  })

  it('imports readable multimodal text while reporting unsupported attachments', () => {
    const conversation = fixtureConversation()
    conversation.mapping.user.message!.content = {
      content_type: 'multimodal_text',
      parts: [
        'Look ',
        { content_type: 'image_asset_pointer', asset_pointer: 'image' },
        { content_type: 'text', text: 'here' },
      ],
    }
    const result = convert([conversation])
    expect(result.payload.tables.chat_messages[0]?.content).toBe('Look here')
    expect(result.stats.omittedContentParts).toBe(1)
  })

  it('references uploaded images and documents once each, preferring the listed name and type', () => {
    const conversation = fixtureConversation()
    conversation.mapping.user.message!.content = {
      content_type: 'multimodal_text',
      parts: [
        { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-Photo1' },
        { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_00ab12' },
        { content_type: 'audio_asset_pointer', asset_pointer: 'sediment://file_00cd34' },
        'What is this?',
      ],
    }
    conversation.mapping.user.message!.metadata = {
      attachments: [
        { id: 'file-Photo1', name: 'cat.jpg', mime_type: 'image/jpeg' },
        { id: 'file-Report9', name: 'report.pdf', mime_type: 'application/pdf' },
        { id: '../escape', name: 'bad.pdf' },
      ],
    }
    const [user] = chatGptImportAdapter.parse([[conversation]]).conversations[0]!.messages
    expect(user?.text).toBe('What is this?')
    expect(user?.attachments).toEqual([
      { sourceId: 'file-Photo1', filename: 'cat.jpg', mimeType: 'image/jpeg' },
      { sourceId: 'file-Report9', filename: 'report.pdf', mimeType: 'application/pdf' },
      { sourceId: 'file_00ab12', filename: null, mimeType: null },
    ])
    expect(chatGptImportAdapter.parse([[conversation]]).stats.omittedContentParts).toBe(1)
  })

  it('moves images a tool generated onto the reply that follows, or onto their own reply', () => {
    const image = (id: string) => ({
      content_type: 'multimodal_text',
      parts: [{ content_type: 'image_asset_pointer', asset_pointer: `file-service://${id}` }],
    })
    const node = (id: string, parent: string | null, role: string, content: unknown, time: number) => ({
      id,
      parent,
      children: [],
      message: { id, author: { role }, create_time: time, content },
    })
    const conversation = {
      id: 'generated',
      title: 'Generated',
      create_time: 1_700_000_000,
      current_node: 'tool-2',
      mapping: {
        user: node('user', null, 'user', { content_type: 'text', parts: ['Draw a cat'] }, 1_700_000_001),
        'tool-1': node('tool-1', 'user', 'tool', image('file-Cat1'), 1_700_000_002),
        answer: node('answer', 'tool-1', 'assistant', { content_type: 'text', parts: ['Here it is'] }, 1_700_000_003),
        again: node('again', 'answer', 'user', { content_type: 'text', parts: ['Another'] }, 1_700_000_004),
        'tool-2': node('tool-2', 'again', 'tool', image('file-Cat2'), 1_700_000_005),
      },
    }
    const { messages } = chatGptImportAdapter.parse([[conversation]]).conversations[0]!
    expect(messages.map(({ role, text, attachments }) => [role, text, attachments.map((a) => a.sourceId)])).toEqual([
      ['user', 'Draw a cat', []],
      ['assistant', 'Here it is', ['file-Cat1']],
      ['user', 'Another', []],
      ['assistant', '', ['file-Cat2']],
    ])
    expect(messages[3]?.timestamp).toBe(1_700_000_005_000)
  })

  it('finds the file id each ZIP entry holds', () => {
    const fileId = chatGptImportAdapter.archiveFileId!
    expect(fileId('file-AbC123-report.pdf')).toBe('file-AbC123')
    expect(fileId('dalle-generations/file-XyZ-0d9c2f.webp')).toBe('file-XyZ')
    expect(fileId('user-123/file_00ab12-photo.png')).toBe('file_00ab12')
    expect(fileId('file-Plain')).toBe('file-Plain')
    expect(fileId('__MACOSX/._file-AbC123-report.pdf')).toBeNull()
    expect(fileId('conversations.json')).toBeNull()
    expect(fileId('profile-file-AbC.png')).toBeNull()
  })

  it('imports code text without executing it', () => {
    const conversation = fixtureConversation()
    const value = {
      ...conversation,
      mapping: {
        root: {
          parent: null,
          message: { author: { role: 'assistant' }, content: { content_type: 'code', text: 'console.log(1)' } },
        },
      },
      current_node: 'root',
    }
    expect(convert([value]).payload.tables.chat_messages[0]?.content).toBe('console.log(1)')
  })

  it('reports empty conversations and refuses a wholly empty import', () => {
    const empty = { id: 'empty', title: 'Empty', mapping: {} }
    expect(convert([fixtureConversation(), empty]).stats).toMatchObject({
      inputConversations: 2,
      importedConversations: 1,
    })
    expect(() => convert([empty])).toThrow('No readable')
    expect(() => convert([])).toThrow('No readable')
  })

  it('rejects invalid records, cycles, broken parents and duplicate export parts', () => {
    expect(() => convert([fixtureConversation(), { title: 'No mapping' }])).toThrow('missing its message mapping')
    const cyclic = fixtureConversation()
    cyclic.mapping.user.parent = 'assistant-active'
    expect(() => convert([cyclic])).toThrow('cyclic')
    const broken = fixtureConversation()
    broken.mapping.user.parent = 'missing'
    expect(() => convert([broken])).toThrow('missing message')
    expect(() => convert([fixtureConversation('missing')])).toThrow('missing message')
    expect(() => prepareConversationImport([[fixtureConversation()], [fixtureConversation()]])).toThrow('duplicate')
    expect(() => convert([{ mapping: { bad: 42 } }])).toThrow('invalid message')
  })

  it('does not recognize native backups, unrelated JSON or mixed providers', () => {
    expect(prepareConversationImport([{ format: 'thunderbolt-export' }])).toBeNull()
    expect(prepareConversationImport([[{ foo: 'bar' }]])).toBeNull()
    expect(prepareConversationImport([[fixtureConversation()], { format: 'thunderbolt-export' }])).toBeNull()
    expect(prepareConversationImport([])).toBeNull()
  })

  it('creates fresh copies on repeat import and handles invalid or equal timestamps', () => {
    const conversation = fixtureConversation()
    conversation.create_time = Number.MAX_VALUE
    conversation.mapping.user.message!.create_time = NaN
    conversation.mapping['assistant-active'].message!.create_time = NaN
    const first = convert([conversation]).payload
    const second = convert([conversation]).payload
    expect(first.tables.chat_threads[0]?.id).not.toBe(second.tables.chat_threads[0]?.id)
    const [a, b] = first.tables.chat_messages.map(({ id }) => uuidTimestamp(id))
    expect(b).toBe(a! + 1)
  })

  it('leaves an untitled conversation without a title so the app shows its translated label', () => {
    const untitled = { ...fixtureConversation(), title: '  ' }
    expect(convert([untitled]).payload.tables.chat_threads[0]?.title).toBeNull()
  })

  it('dates a conversation without its own timestamp from its first dated message, not today', () => {
    const parsed = {
      conversations: [
        {
          title: 'Undated',
          timestamp: null,
          messages: [
            { role: 'user' as const, text: 'Hi', attachments: [], timestamp: null },
            { role: 'assistant' as const, text: 'Hello', attachments: [], timestamp: 1_600_000_000_000 },
          ],
        },
      ],
      stats: chatGptImportAdapter.parse([[fixtureConversation()]]).stats,
    }
    const { payload } = createConversationImport(chatGptImportAdapter, parsed, new Date('2026-01-01'))
    expect(uuidTimestamp(payload.tables.chat_threads[0]!.id)).toBe(1_600_000_000_000)
    expect(payload.tables.chat_messages.map(({ id }) => uuidTimestamp(id))).toEqual([
      1_600_000_000_000, 1_600_000_000_001,
    ])
  })

  it('allows another adapter to reuse the conversion pipeline without ChatGPT fields', () => {
    const adapter: ConversationImportAdapter = {
      id: 'example',
      label: 'Example',
      accepts: (payload) => payload === 'example',
      parse: () => ({
        conversations: [
          {
            title: 'Reusable',
            timestamp: 1_700_000_000_000,
            messages: [{ role: 'user', text: 'Hello', attachments: [], timestamp: null }],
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
    const result = prepareConversationImport(['example'], [adapter])
    expect(result?.source).toBe('Example')
    expect(result?.payload.tables.chat_messages[0]).toMatchObject({ content: 'Hello', parentId: null })
    expect(
      createConversationImport(
        chatGptImportAdapter,
        chatGptImportAdapter.parse([[fixtureConversation()]]),
        new Date('2026-01-01'),
      ).payload.exportedAt,
    ).toBe('2026-01-01T00:00:00.000Z')
  })
})
