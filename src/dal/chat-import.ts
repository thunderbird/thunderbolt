/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '@/lib/utils'
import { renameFileRefs } from '@/office/file-refs'
import { v5 as uuidv5 } from 'uuid'
import { chatExportKind } from './export'
import type { IncludedTableName } from './table-specs'

/** The chat an import file holds, when it holds exactly one. */
export type ChatFileSummary = {
  title: string | null
  messageCount: number
}

/** The only tables a single-chat file writes. */
type ChatTables = { chat_threads: unknown[]; chat_messages: unknown[] }

/** The two tables a single chat is made of, in the order they're written: the thread before its messages. */
export const chatTables = ['chat_threads', 'chat_messages'] as const satisfies ReadonlyArray<keyof ChatTables>

export type ChatTableName = (typeof chatTables)[number]

/** Whether `table` is one of {@link chatTables}. */
export const isChatTable = (table: string): table is ChatTableName => (chatTables as readonly string[]).includes(table)

/** Fixed namespace for the ids an imported chat gets in another account. Changing it would duplicate re-imports. */
const chatImportNamespace = '067ecc91-ea3c-4250-9862-0630956daf59'

/** A uuid v7 (what the app gives chats and messages), whose first half encodes the time and so its sort order. */
const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Characters of a uuid v7 kept whole: the 48-bit timestamp, the version and 30 of the generator's 32 counter bits.
 * The `uuid` package's v7 counts 12 bits after the version, 6 after the variant, 8 in the next byte and 6 in the
 * high bits of the one after, so the char at this index is shared (2 counter bits, 2 random) and {@link ownedId}
 * merges it.
 */
const keptPrefixLength = 25

/**
 * A new id for `id` under `ownerKey`, the same on every import. Messages are listed in id order, so a uuid v7 keeps
 * its timestamp, version and the generator's whole 32-bit counter, and the remaining 42 bits (the counter's byte
 * shares 2 of them) are derived: the copy sorts like the original, also within one millisecond, and before any
 * message written after the import. A crafted id steered onto an existing row is stopped by the importer, which
 * updates a stored row only when it belongs to the same copy. Any other id is derived whole.
 */
const ownedId = (ownerKey: string, id: string): string => {
  const derived = uuidv5(`${ownerKey}:${id}`, chatImportNamespace)
  if (!uuidV7.test(id)) {
    return derived
  }
  const sharedNibble = (
    (parseInt(id[keptPrefixLength], 16) & 0b1100) |
    (parseInt(derived[keptPrefixLength], 16) & 0b11)
  ).toString(16)
  return `${id.slice(0, keptPrefixLength)}${sharedNibble}${derived.slice(keptPrefixLength + 1)}`
}

/**
 * The id an attachment of a copied chat is stored under. The `:file:` infix keeps it from ever equalling a message id
 * derived from the same source, and the importer writes the file's bytes under the same id, so the copy's references
 * and its files agree.
 */
export const ownedFileId = (ownerKey: string, id: string): string =>
  uuidv5(`${ownerKey}:file:${id}`, chatImportNamespace)

const rowsOf = (tables: Record<string, unknown>, name: keyof ChatTables): unknown[] => {
  const rows = tables[name]
  return Array.isArray(rows) ? rows : []
}

type ChatCheckState = {
  thread: { id: string; title: string | null } | null
  messageCount: number
  /** The thread the first message named, which every later one must name too. Read only once a message arrived. */
  messageThreadId: unknown
  isValid: boolean
}

/**
 * Checks rows one at a time for the one chat a file must hold: exactly one thread with a string id, and every message
 * a row of that thread. It keeps a few fixed facts, never the rows, and stops collecting once the rows rule the file
 * out, so a chat of any size is checked in constant memory, whatever order its tables arrive in.
 */
export const createChatCheck = () => {
  const state: ChatCheckState = { thread: null, messageCount: 0, messageThreadId: undefined, isValid: true }
  return {
    add: (table: ChatTableName, row: unknown): void => {
      if (!state.isValid) {
        return
      }
      if (table === 'chat_threads') {
        if (state.thread || !isRecord(row) || typeof row.id !== 'string') {
          state.isValid = false
          return
        }
        state.thread = { id: row.id, title: typeof row.title === 'string' ? row.title : null }
        return
      }
      if (!isRecord(row) || (state.messageCount > 0 && row.chatThreadId !== state.messageThreadId)) {
        state.isValid = false
        return
      }
      state.messageThreadId = row.chatThreadId
      state.messageCount += 1
    },
    /** The chat, or null when the rows don't make exactly one. */
    result: (): ChatFileSummary | null => {
      const { thread } = state
      if (!state.isValid || !thread || (state.messageCount > 0 && state.messageThreadId !== thread.id)) {
        return null
      }
      return { title: thread.title, messageCount: state.messageCount }
    },
  }
}

/**
 * Recognizes a file holding one chat: exactly one thread, and every message belongs to it. A file marked
 * `kind: 'chat'` may carry other tables (a later format may add some), which the import ignores; an unmarked one (an
 * older or hand-made file) must hold nothing else, so a full backup is never taken for a chat.
 */
export const detectChatImport = (tables: Record<string, unknown>, kind: unknown): ChatFileSummary | null => {
  const isOnlyChat = Object.entries(tables).every(
    ([name, rows]) => isChatTable(name) || (Array.isArray(rows) && rows.length === 0),
  )
  if (kind !== chatExportKind && !isOnlyChat) {
    return null
  }
  const check = createChatCheck()
  chatTables.forEach((table) => rowsOf(tables, table).forEach((row) => check.add(table, row)))
  return check.result()
}

/** Just the chat of a file {@link detectChatImport} accepted, without any other table it carries. */
export const chatTablesOf = (tables: Record<string, unknown>): ChatTables => ({
  chat_threads: rowsOf(tables, 'chat_threads'),
  chat_messages: rowsOf(tables, 'chat_messages'),
})

/** The rows of a chat under ids of its own, one row at a time. See {@link rekeyChat}. */
type ChatRekey = {
  thread: (row: Record<string, unknown>) => Record<string, unknown>
  message: (row: Record<string, unknown>) => Record<string, unknown>
}

/** Derives the owner's id for a value, leaving anything that isn't a string id as it is. */
const ownedIdOf = (ownerKey: string) => (id: unknown) => (typeof id === 'string' ? ownedId(ownerKey, id) : id)

/**
 * Maps a chat's rows to ids of their own, one row at a time. Every id is derived from `ownerKey` and that row's own
 * ids alone, so a chat of any size can be re-keyed as it streams, and the result matches {@link rekeyChat}'s.
 */
export const createChatRekey = (
  ownerKey: string,
  { renameFiles }: { renameFiles: boolean | ReadonlySet<string> },
): ChatRekey => {
  const renameFile = (id: string) =>
    renameFiles === true || (renameFiles !== false && renameFiles.has(id)) ? ownedFileId(ownerKey, id) : id
  const rekey = ownedIdOf(ownerKey)
  return {
    thread: (thread) => ({ ...thread, id: rekey(thread.id), projectId: null, acpSessionId: null }),
    message: (message) => ({
      ...message,
      id: rekey(message.id),
      chatThreadId: rekey(message.chatThreadId),
      parentId: rekey(message.parentId),
      parts: renameFiles ? renameFileRefs(message.parts, renameFile) : message.parts,
    }),
  }
}

/** A row mapper per table, for the tables that get ids of their own. */
type RowMapper = (row: Record<string, unknown>) => Record<string, unknown>
export type RowMappers = Partial<Record<IncludedTableName, RowMapper>>

/**
 * Row mappers for a full backup from another account. The backend matches chat threads, messages, projects and
 * triggers on `id` alone, so another account's ids would be dropped on upload. They get ids derived like a chat copy's
 * (see {@link rekeyChat}); a thread's `projectId` follows its project. Tables not listed keep their ids.
 */
export const createBackupRekey = (
  ownerKey: string,
  options: { renameFiles: boolean | ReadonlySet<string> },
): Record<'chat_threads' | 'chat_messages' | 'projects' | 'triggers', RowMapper> => {
  const chat = createChatRekey(ownerKey, options)
  const rekey = ownedIdOf(ownerKey)
  const rekeyRow: RowMapper = (row) => ({ ...row, id: rekey(row.id) })
  return {
    chat_threads: (row) => ({ ...chat.thread(row), projectId: rekey(row.projectId) }),
    chat_messages: chat.message,
    projects: rekeyRow,
    triggers: rekeyRow,
  }
}

/**
 * The chat of a file {@link detectChatImport} accepted, under ids of its own. The backend matches chat rows on `id`
 * alone and only lets the owner update them, so another account's ids would be dropped on upload. Each id is derived
 * from `ownerKey` (the importing user, or this device when signed out) and the original id, keeping the original's
 * sort order (see {@link ownedId}), so importing the same file again under the same key updates the copy. A different
 * key (after signing in, or a new device id after signing out) makes another copy. Attachment references move to
 * {@link ownedFileId} too when `renameFiles` is set (all of them, or only the ids in the given set, the files the
 * archive holds): an archive stores its files under those ids, so references and bytes agree, and a reference to a file
 * it lacks keeps its id. A JSON file carries no files, so its references keep their ids, which still open the files on a device
 * that has them.
 *
 * The project and ACP session belong to the other account, so the thread drops them.
 */
export const rekeyChat = (
  tables: Record<string, unknown>,
  ownerKey: string,
  options: { renameFiles: boolean | ReadonlySet<string> },
): ChatTables => {
  const rekey = createChatRekey(ownerKey, options)
  const { chat_threads: threads, chat_messages: messages } = chatTablesOf(tables)
  return {
    chat_threads: threads.filter(isRecord).map(rekey.thread),
    chat_messages: messages.filter(isRecord).map(rekey.message),
  }
}
