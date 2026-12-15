/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { v7 as uuidv7 } from 'uuid'
import { ConversationImportError } from './errors'

import type { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import type { ExportSummary } from '@/dal/import'
import { buildAttachmentPart, isAttachmentPart } from '@/lib/attachments'
import { chatGptImportAdapter } from './chatgpt'
import type { ConversationFileSource, ConversationFileTarget } from './files'
import type { ConversationImportAdapter, ImportedAttachment, ImportedMessage, ParsedConversations } from './types'

export type {
  ConversationImportAdapter,
  ConversationImportStats,
  ImportedAttachment,
  ImportedConversation,
  ImportedMessage,
  ParsedConversations,
} from './types'

/** Register future providers here; file reading, preview and database writes stay shared. */
export const conversationImportAdapters: readonly ConversationImportAdapter[] = [chatGptImportAdapter]

/** What a conversation import does with the files its messages refer to. */
export type ConversationFileCounts = {
  /** Files the import stores, each once however many messages show it. */
  imported: number
  bytes: number
  /** Files the messages refer to that the export doesn't hold, or that the app can't store. */
  omitted: number
}

/**
 * Give each file a message refers to one local id, the first time any message refers to it. Files the source can't
 * find are remembered as omitted, so a file shown in several messages is counted once either way.
 */
const createFileResolver = (files: ConversationFileSource | undefined) => {
  const targets = new Map<string, ConversationFileTarget>()
  const omitted = new Set<string>()
  const resolve = (attachment: ImportedAttachment): ConversationFileTarget | null => {
    const known = targets.get(attachment.sourceId)
    if (known || omitted.has(attachment.sourceId)) {
      return known ?? null
    }
    const file = files?.(attachment)
    if (!file) {
      omitted.add(attachment.sourceId)
      return null
    }
    const target = { ...file, id: crypto.randomUUID() }
    targets.set(attachment.sourceId, target)
    return target
  }
  return { resolve, targets: () => [...targets.values()], omitted: () => omitted.size }
}

/** The message's parts in the composer's order: its text, then its files. */
const messageParts = (message: ImportedMessage, files: readonly ConversationFileTarget[]) => [
  ...(message.text.trim() ? [{ type: 'text' as const, text: message.text }] : []),
  ...files.map(({ id, filename, mimeType }) => buildAttachmentPart({ localFileId: id, filename, mimeType })),
]

/**
 * Map provider-neutral conversations to the existing atomic backup import format. With a file source, each message's
 * files become attachment parts under fresh local ids, and the targets say what to store before the rows. A message
 * left with neither text nor a file it can show is skipped, and so is a conversation left with no messages.
 */
export const createConversationImport = (
  adapter: ConversationImportAdapter,
  parsed: ParsedConversations,
  now = new Date(),
  files?: ConversationFileSource,
) => {
  const threads: (typeof chatThreadsTable.$inferInsert)[] = []
  const messages: (typeof chatMessagesTable.$inferInsert)[] = []
  const resolver = createFileResolver(files)
  const stats = { ...parsed.stats, importedConversations: 0, importedMessages: 0 }
  for (const conversation of parsed.conversations) {
    const timestamp =
      conversation.timestamp ??
      conversation.messages.find((message) => message.timestamp !== null)?.timestamp ??
      now.getTime()
    const threadId = uuidv7({ msecs: timestamp })
    let parentId: string | null = null
    let lastTimestamp = timestamp - 1
    for (const message of conversation.messages) {
      const parts = messageParts(
        message,
        message.attachments.map(resolver.resolve).filter((target) => target !== null),
      )
      if (parts.length === 0) {
        stats.omittedMessages += 1
        continue
      }
      // UUIDv7 timestamps drive ordering in Thunderbolt, including exports with equal timestamps.
      lastTimestamp = Math.max(message.timestamp ?? timestamp, lastTimestamp + 1)
      const id = uuidv7({ msecs: lastTimestamp })
      messages.push({
        id,
        chatThreadId: threadId,
        parentId,
        role: message.role,
        content: message.text,
        parts,
        modelId: null,
        metadata: {},
      })
      stats.importedMessages += 1
      parentId = id
    }
    if (parentId !== null) {
      threads.push({ id: threadId, title: conversation.title })
      stats.importedConversations += 1
    }
  }
  const targets = resolver.targets()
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
    stats,
    targets,
    files: {
      imported: targets.length,
      bytes: targets.reduce((total, target) => total + target.size, 0),
      omitted: resolver.omitted(),
    } satisfies ConversationFileCounts,
  }
}

/** The backup-format envelope a conversation import writes. */
export type ConversationPayload = ReturnType<typeof createConversationImport>['payload']

/**
 * The payload without the attachment parts of files that weren't stored after all (the ZIP changed, or an entry
 * couldn't be read), so no message shows a broken card. A message left empty is dropped and its child relinked to its
 * parent, and a chat left with no messages is dropped too.
 */
export const withoutMissingFiles = (
  payload: ConversationPayload,
  missing: ReadonlySet<string>,
): ConversationPayload => {
  if (missing.size === 0) {
    return payload
  }
  const droppedParent = new Map<string, string | null>()
  const liveParent = (id: string | null | undefined): string | null =>
    id && droppedParent.has(id) ? liveParent(droppedParent.get(id)) : (id ?? null)
  const messages = payload.tables.chat_messages.flatMap((message) => {
    const parts = (message.parts ?? []).filter(
      (part) => !(isAttachmentPart(part) && missing.has(part.data.localFileId)),
    )
    const parentId = liveParent(message.parentId)
    if (parts.length === 0) {
      droppedParent.set(message.id, parentId)
      return []
    }
    return [{ ...message, parts, parentId }]
  })
  const kept = new Set(messages.map((message) => message.chatThreadId))
  const threads = payload.tables.chat_threads.filter((thread) => kept.has(thread.id))
  return { ...payload, tables: { chat_threads: threads, chat_messages: messages } }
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

/**
 * Detect a provider and prepare a preview without writing any data. Null means unrecognized input. Without a file
 * source (JSON picked on its own), every file the messages refer to is counted as omitted.
 */
export const prepareConversationImport = (
  payloads: readonly unknown[],
  adapters = conversationImportAdapters,
  fileSourceFor?: (adapter: ConversationImportAdapter) => ConversationFileSource,
) => {
  if (!payloads.length) {
    return null
  }
  const adapter = adapters.find((candidate) => payloads.every(candidate.accepts))
  if (!adapter) {
    return null
  }
  const prepared = createConversationImport(adapter, adapter.parse(payloads), new Date(), fileSourceFor?.(adapter))
  if (!prepared.payload.tables.chat_threads.length) {
    throw new ConversationImportError(
      { code: 'no_messages' },
      'No readable user or assistant messages were found in this export.',
    )
  }
  return prepared
}
