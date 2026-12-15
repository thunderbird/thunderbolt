/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A file a message refers to, by the provider's own id. The shared reader matches it to a file in the export's ZIP;
 * one it can't find, or can't store, is counted and left out rather than shown as a broken card.
 */
export type ImportedAttachment = {
  sourceId: string
  /** The name the user saw, when the export records one. */
  filename: string | null
  /** The type the export declares, when it declares one; otherwise it's taken from the file's extension. */
  mimeType: string | null
}

/** Provider-neutral messages in conversation order; timestamps are Unix milliseconds. */
export type ImportedMessage = {
  role: 'user' | 'assistant'
  /** May be empty when the message carries only attachments. */
  text: string
  attachments: ImportedAttachment[]
  timestamp: number | null
}

export type ImportedConversation = {
  /** Null when the export has none; the app then shows its translated "Untitled chat" label. */
  title: string | null
  timestamp: number | null
  messages: ImportedMessage[]
}

export type ConversationImportStats = {
  inputConversations: number
  importedConversations: number
  importedMessages: number
  omittedMessages: number
  omittedContentParts: number
  unselectedNodes: number
}

export type ParsedConversations = {
  conversations: ImportedConversation[]
  stats: ConversationImportStats
}

/**
 * Implement this contract for ChatGPT, Claude, Gemini, or another export format.
 * Adapters validate untrusted JSON and return ordered conversations without
 * database IDs, account ownership, file IO, or persistence side effects.
 */
export type ConversationImportAdapter = {
  id: string
  label: string
  /** Identify conversation JSON inside a ZIP; unrelated files are never decompressed. */
  acceptsArchiveEntry?: (path: string) => boolean
  /** The provider file id a ZIP entry holds, matching {@link ImportedAttachment.sourceId}; null for any other entry. */
  archiveFileId?: (path: string) => string | null
  /** Recognize the container shape; parse must still validate every record. */
  accepts: (payload: unknown) => boolean
  /** All selected JSON files belong to one export. Throw before any DB writes on invalid input. */
  parse: (payloads: readonly unknown[]) => ParsedConversations
}
