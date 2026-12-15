/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { baseName } from '@/lib/file-types'
import { ConversationImportError } from './errors'

import type {
  ConversationImportAdapter,
  ImportedAttachment,
  ImportedConversation,
  ImportedMessage,
  ParsedConversations,
} from './types'

type JsonRecord = Record<string, unknown>
type MessageNode = { parent: string | null; message: JsonRecord | null }

/** True for a plain JSON object: not null and not an array. */
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** ChatGPT exports use seconds; tolerate millisecond and ISO timestamps in older exports. */
const timestampFrom = (value: unknown): number | null => {
  const milliseconds =
    typeof value === 'number'
      ? Math.abs(value) < 1_000_000_000_000
        ? value * 1000
        : value
      : typeof value === 'string'
        ? Date.parse(value)
        : NaN
  return Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds < 2 ** 48 ? Math.trunc(milliseconds) : null
}

/**
 * The conversation list in one ChatGPT payload: a bare array (`conversations.json` or a split part) or an object with a
 * `conversations` array. Returns the list as-is, so an empty array is a valid empty export; null means the payload is
 * not a ChatGPT conversations file.
 */
const conversationsFrom = (payload: unknown): unknown[] | null =>
  Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.conversations)
      ? payload.conversations
      : null

/** Follow parent pointers so regenerated answers never get merged into one transcript. */
const activePath = (mapping: JsonRecord, currentNode: unknown): { path: MessageNode[]; unselected: number } => {
  const nodes = new Map<string, MessageNode>()
  for (const [id, value] of Object.entries(mapping)) {
    if (
      !isRecord(value) ||
      (value.parent != null && typeof value.parent !== 'string') ||
      (value.message != null && !isRecord(value.message))
    ) {
      throw new ConversationImportError(
        { code: 'invalid_node' },
        'The ChatGPT export contains an invalid message node.',
      )
    }
    nodes.set(id, {
      parent: typeof value.parent === 'string' ? value.parent : null,
      message: isRecord(value.message) ? value.message : null,
    })
  }
  if (nodes.size === 0) {
    return { path: [], unselected: 0 }
  }
  const parents = new Set([...nodes.values()].map((node) => node.parent))
  const latestLeaf = [...nodes.entries()]
    .filter(([id]) => !parents.has(id))
    .sort(
      ([, a], [, b]) => (timestampFrom(b.message?.create_time) ?? 0) - (timestampFrom(a.message?.create_time) ?? 0),
    )[0]?.[0]
  const selected = typeof currentNode === 'string' && currentNode.length > 0 ? currentNode : latestLeaf
  if (!selected) {
    throw new ConversationImportError({ code: 'cyclic_tree' }, 'The ChatGPT export contains a cyclic message tree.')
  }
  const path: MessageNode[] = []
  const visited = new Set<string>()
  let id: string | null = selected
  while (id !== null) {
    if (visited.has(id)) {
      throw new ConversationImportError({ code: 'cyclic_tree' }, 'The ChatGPT export contains a cyclic message tree.')
    }
    visited.add(id)
    const node = nodes.get(id)
    if (!node) {
      throw new ConversationImportError(
        { code: 'missing_node' },
        'The ChatGPT export references a missing message node.',
      )
    }
    path.push(node)
    id = node.parent
  }
  return { path: path.reverse(), unselected: nodes.size - path.length }
}

/** A ChatGPT file id: `file-` and base62 for older uploads, `file_` and hex for newer ones. */
const fileId = /file[-_][A-Za-z0-9]+/.source
const fileIdPattern = new RegExp(`^${fileId}$`)
/** An exported file's name: its id, then an optional `-<original name>` or extension (`file-AbC-report.pdf`, `file_00ab.png`). */
const archiveFileNamePattern = new RegExp(`^(${fileId})(?:[-.]|$)`)

/** The file id an image part points at (`file-service://file-…` or `sediment://file_…`), or null. */
const assetId = (pointer: unknown): string | null => {
  const id = typeof pointer === 'string' ? pointer.replace(/^[a-z-]+:\/\//, '') : null
  return id !== null && fileIdPattern.test(id) ? id : null
}

type MessageContent = {
  text: string
  /** File ids of the images among the parts, in order. */
  images: string[]
  /** Parts that are neither text nor an image, such as voice recordings. */
  omittedParts: number
}

/** Extract readable text and image references, counting the parts neither covers. */
const contentFrom = (content: unknown): MessageContent => {
  if (!isRecord(content) || !['text', 'code', 'multimodal_text'].includes(String(content.content_type))) {
    return { text: '', images: [], omittedParts: 0 }
  }
  const parts: unknown[] = Array.isArray(content.parts)
    ? content.parts
    : typeof content.text === 'string'
      ? [content.text]
      : []
  const texts: string[] = []
  const images: string[] = []
  let omittedParts = 0
  for (const part of parts) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    if (isRecord(part) && ['text', 'audio_transcription'].includes(String(part.content_type))) {
      const text =
        typeof part.text === 'string' ? part.text : typeof part.transcript === 'string' ? part.transcript : null
      if (text !== null) {
        texts.push(text)
        continue
      }
    }
    const image = isRecord(part) && part.content_type === 'image_asset_pointer' ? assetId(part.asset_pointer) : null
    if (image) {
      images.push(image)
      continue
    }
    omittedParts += 1
  }
  return { text: texts.join(''), images, omittedParts }
}

/**
 * The files a message refers to: its image parts and the uploads listed in `metadata.attachments`, once each. An
 * uploaded image appears in both, and the listing carries its name and type, so the listing wins.
 */
const attachmentsFrom = (message: JsonRecord, images: readonly string[]): ImportedAttachment[] => {
  const listed =
    isRecord(message.metadata) && Array.isArray(message.metadata.attachments) ? message.metadata.attachments : []
  const byId = new Map<string, ImportedAttachment>()
  for (const entry of listed) {
    if (isRecord(entry) && typeof entry.id === 'string' && fileIdPattern.test(entry.id)) {
      byId.set(entry.id, {
        sourceId: entry.id,
        filename: typeof entry.name === 'string' && entry.name.trim() ? entry.name : null,
        mimeType: typeof entry.mime_type === 'string' ? entry.mime_type : null,
      })
    }
  }
  for (const id of images) {
    if (!byId.has(id)) {
      byId.set(id, { sourceId: id, filename: null, mimeType: null })
    }
  }
  return [...byId.values()]
}

/** Validate the whole selection before exposing a preview or producing a database envelope. */
const parseChatGpt = (payloads: readonly unknown[]): ParsedConversations => {
  const conversations: ImportedConversation[] = []
  const stats = {
    inputConversations: 0,
    importedConversations: 0,
    importedMessages: 0,
    omittedMessages: 0,
    omittedContentParts: 0,
    unselectedNodes: 0,
  }
  const sourceIds = new Set<string>()
  for (const payload of payloads) {
    const entries = conversationsFrom(payload)
    if (!entries) {
      throw new ConversationImportError(
        { code: 'not_a_conversations_file' },
        'Select the conversations JSON files from your ChatGPT export.',
      )
    }
    for (const value of entries) {
      stats.inputConversations += 1
      if (!isRecord(value) || !isRecord(value.mapping)) {
        throw new ConversationImportError(
          { code: 'missing_mapping', conversation: stats.inputConversations },
          `Conversation ${stats.inputConversations} is missing its message mapping.`,
        )
      }
      const sourceId = typeof value.id === 'string' ? value.id : value.conversation_id
      if (typeof sourceId === 'string') {
        if (sourceIds.has(sourceId)) {
          throw new ConversationImportError(
            { code: 'duplicate_conversations' },
            'The selected files contain duplicate ChatGPT conversations. Select each export part only once.',
          )
        }
        sourceIds.add(sourceId)
      }
      const { path, unselected } = activePath(value.mapping, value.current_node)
      stats.unselectedNodes += unselected
      const messages: ImportedMessage[] = []
      // Images a tool made (DALL·E and later image generation) belong to the reply that follows them.
      const generated: { attachments: ImportedAttachment[]; timestamp: number | null } = {
        attachments: [],
        timestamp: null,
      }
      const takeGenerated = () => {
        const taken = generated.attachments
        generated.attachments = []
        generated.timestamp = null
        return taken
      }
      const flushGenerated = () => {
        if (generated.attachments.length > 0) {
          const { timestamp } = generated
          messages.push({ role: 'assistant', text: '', attachments: takeGenerated(), timestamp })
        }
      }
      for (const { message } of path) {
        if (!message) {
          continue
        }
        const role = isRecord(message.author) ? message.author.role : null
        const hidden = isRecord(message.metadata) && message.metadata.is_visually_hidden_from_conversation === true
        const shown =
          !hidden &&
          (message.channel == null || message.channel === 'final') &&
          (message.recipient == null || message.recipient === 'all')
        const content = contentFrom(message.content)
        if (shown && role === 'tool' && content.images.length > 0) {
          generated.timestamp ??= timestampFrom(message.create_time)
          generated.attachments.push(...attachmentsFrom(message, content.images))
          continue
        }
        if (!shown || (role !== 'user' && role !== 'assistant')) {
          stats.omittedMessages += 1
          continue
        }
        if (role === 'user') {
          flushGenerated()
        }
        stats.omittedContentParts += content.omittedParts
        const attachments = attachmentsFrom(message, content.images)
        if (role === 'assistant') {
          attachments.unshift(...takeGenerated())
        }
        if (!content.text.trim() && attachments.length === 0) {
          stats.omittedMessages += 1
          continue
        }
        messages.push({ role, text: content.text, attachments, timestamp: timestampFrom(message.create_time) })
      }
      flushGenerated()
      if (!messages.length) {
        continue
      }
      conversations.push({
        title: typeof value.title === 'string' && value.title.trim() ? value.title : null,
        timestamp: timestampFrom(value.create_time),
        messages,
      })
      stats.importedMessages += messages.length
    }
  }
  stats.importedConversations = conversations.length
  return { conversations, stats }
}

export const chatGptImportAdapter: ConversationImportAdapter = {
  id: 'chatgpt',
  label: 'ChatGPT',
  acceptsArchiveEntry: (path) =>
    !path.split('/').includes('__MACOSX') && /(?:^|\/)conversations(?:-\d+)?\.json$/i.test(path),
  archiveFileId: (path) => {
    if (path.split('/').includes('__MACOSX')) {
      return null
    }
    return archiveFileNamePattern.exec(baseName(path))?.[1] ?? null
  },
  accepts: (payload) => {
    const conversations = conversationsFrom(payload)
    return (
      conversations !== null &&
      (conversations.length === 0 || conversations.some((value) => isRecord(value) && isRecord(value.mapping)))
    )
  },
  parse: parseChatGpt,
}
