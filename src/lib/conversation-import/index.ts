/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { v7 as uuidv7 } from 'uuid'
import { ConversationImportError } from './errors'

import type { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import type { ExportSummary } from '@/dal/import'
import { chatGptImportAdapter } from './chatgpt'
import type { ConversationImportAdapter, ParsedConversations } from './types'

export type {
  ConversationImportAdapter,
  ConversationImportStats,
  ImportedConversation,
  ImportedMessage,
  ParsedConversations,
} from './types'

/** Register future providers here; file reading, preview and database writes stay shared. */
export const conversationImportAdapters: readonly ConversationImportAdapter[] = [chatGptImportAdapter]

/** Map provider-neutral conversations to the existing atomic backup import format. */
export const createConversationImport = (
  adapter: ConversationImportAdapter,
  parsed: ParsedConversations,
  now = new Date(),
) => {
  const threads: (typeof chatThreadsTable.$inferInsert)[] = []
  const messages: (typeof chatMessagesTable.$inferInsert)[] = []
  for (const conversation of parsed.conversations) {
    const timestamp =
      conversation.timestamp ??
      conversation.messages.find((message) => message.timestamp !== null)?.timestamp ??
      now.getTime()
    const threadId = uuidv7({ msecs: timestamp })
    threads.push({ id: threadId, title: conversation.title })
    let parentId: string | null = null
    let lastTimestamp = timestamp - 1
    for (const message of conversation.messages) {
      // UUIDv7 timestamps drive ordering in Thunderbolt, including exports with equal timestamps.
      lastTimestamp = Math.max(message.timestamp ?? timestamp, lastTimestamp + 1)
      const id = uuidv7({ msecs: lastTimestamp })
      messages.push({
        id,
        chatThreadId: threadId,
        parentId,
        role: message.role,
        content: message.text,
        parts: [{ type: 'text', text: message.text }],
        modelId: null,
        metadata: {},
      })
      parentId = id
    }
  }
  return {
    payload: {
      format: 'thunderbolt-export',
      schemaVersion: 1,
      exportedAt: now.toISOString(),
      user: { id: `${adapter.id}-import`, email: null },
      tables: { chat_threads: threads, chat_messages: messages },
    },
    summary: conversationImportSummary(threads.length + messages.length),
    source: adapter.label,
    stats: parsed.stats,
  }
}

/** A conversation import writes only chats it creates, so there is no account, single chat, memory or key to flag. */
const conversationImportSummary = (totalRows: number): ExportSummary => ({
  totalRows,
  exportedAtLabel: null,
  sourceEmail: null,
  accountMismatch: false,
  chat: null,
  memoryContent: null,
  sensitive: null,
})

/** Detect a provider and prepare a preview without writing any data. Null means unrecognized input. */
export const prepareConversationImport = (payloads: readonly unknown[], adapters = conversationImportAdapters) => {
  if (!payloads.length) {
    return null
  }
  const adapter = adapters.find((candidate) => payloads.every(candidate.accepts))
  if (!adapter) {
    return null
  }
  const parsed = adapter.parse(payloads)
  if (!parsed.conversations.length) {
    throw new ConversationImportError(
      { code: 'no_messages' },
      'No readable user or assistant messages were found in this export.',
    )
  }
  return createConversationImport(adapter, parsed)
}
