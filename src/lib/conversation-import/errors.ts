/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Why a conversation export was refused; the display boundary maps each code to translated copy. */
export type ConversationImportErrorCode =
  | 'no_file'
  | 'mixed_selection'
  | 'unsupported_selection'
  | 'selection_too_large'
  | 'archive_no_conversations'
  | 'archive_multiple_providers'
  | 'archive_too_large'
  | 'archive_duplicate_filenames'
  | 'archive_unparseable_entry'
  | 'archive_invalid_conversations'
  | 'archive_damaged'
  | 'not_a_conversations_file'
  | 'missing_mapping'
  | 'duplicate_conversations'
  | 'invalid_node'
  | 'cyclic_tree'
  | 'missing_node'
  | 'no_messages'

/** A refusal reason; codes that name a file or conversation carry it so the translated copy can too. */
export type ConversationImportReason =
  | { code: 'archive_unparseable_entry'; filename: string }
  | { code: 'missing_mapping'; conversation: number }
  | { code: Exclude<ConversationImportErrorCode, 'archive_unparseable_entry' | 'missing_mapping'> }

/**
 * A safe-to-display export validation error; never include conversation content in its message or reason. The
 * message stays English for logs; `describeImportError` translates by `reason`.
 */
export class ConversationImportError extends Error {
  readonly reason: ConversationImportReason

  constructor(reason: ConversationImportReason, message: string) {
    super(message)
    this.name = 'ConversationImportError'
    this.reason = reason
  }
}

/** The error for a ZIP that can't be opened or read: damaged, encrypted, or over the import size limit. */
export const archiveDamagedError = () =>
  new ConversationImportError(
    { code: 'archive_damaged' },
    'The ZIP is damaged, encrypted, or exceeds the import size limit. Download a fresh export or extract its conversation JSON files.',
  )
