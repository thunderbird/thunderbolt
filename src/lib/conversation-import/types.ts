/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Provider-neutral text messages in conversation order; timestamps are Unix milliseconds. */
export type ImportedMessage = {
  role: 'user' | 'assistant'
  text: string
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
  /** Recognize the container shape; parse must still validate every record. */
  accepts: (payload: unknown) => boolean
  /** All selected JSON files belong to one export. Throw before any DB writes on invalid input. */
  parse: (payloads: readonly unknown[]) => ParsedConversations
}
