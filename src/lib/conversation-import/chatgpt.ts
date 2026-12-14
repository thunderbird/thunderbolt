/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ConversationImportError } from './errors'

import type { ConversationImportAdapter, ImportedConversation, ImportedMessage, ParsedConversations } from './types'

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

/** Extract only supported readable text, counting media that cannot be imported. */
const textFrom = (content: unknown): { text: string; omittedParts: number } => {
  if (!isRecord(content) || !['text', 'code', 'multimodal_text'].includes(String(content.content_type))) {
    return { text: '', omittedParts: 0 }
  }
  const parts: unknown[] = Array.isArray(content.parts)
    ? content.parts
    : typeof content.text === 'string'
      ? [content.text]
      : []
  const texts = parts.map((part) => {
    if (typeof part === 'string') {
      return part
    }
    if (isRecord(part) && ['text', 'audio_transcription'].includes(String(part.content_type))) {
      return typeof part.text === 'string' ? part.text : typeof part.transcript === 'string' ? part.transcript : null
    }
    return null
  })
  return {
    text: texts.filter((part) => part !== null).join(''),
    omittedParts: texts.filter((part) => part === null).length,
  }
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
      for (const { message } of path) {
        if (!message) {
          continue
        }
        const role = isRecord(message.author) ? message.author.role : null
        const hidden = isRecord(message.metadata) && message.metadata.is_visually_hidden_from_conversation === true
        if (
          (role !== 'user' && role !== 'assistant') ||
          hidden ||
          (message.channel != null && message.channel !== 'final') ||
          (message.recipient != null && message.recipient !== 'all')
        ) {
          stats.omittedMessages += 1
          continue
        }
        const { text, omittedParts } = textFrom(message.content)
        stats.omittedContentParts += omittedParts
        if (!text.trim()) {
          stats.omittedMessages += 1
          continue
        }
        messages.push({ role, text, timestamp: timestampFrom(message.create_time) })
      }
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
  accepts: (payload) => {
    const conversations = conversationsFrom(payload)
    return (
      conversations !== null &&
      (conversations.length === 0 || conversations.some((value) => isRecord(value) && isRecord(value.mapping)))
    )
  },
  parse: parseChatGpt,
}
