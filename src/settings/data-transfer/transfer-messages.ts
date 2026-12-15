/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ConversationImportError } from '@/lib/conversation-import/errors'
import { ArchiveImportError } from '@/dal/archive-format'
import { ImportFormatError } from '@/dal/import'
import { loggableError } from '@/lib/loggable-error'
import { i18n } from '@/i18n'
import type { Formatters } from '@/i18n/format'
import { msg } from '@lingui/core/macro'

/** Thrown when a JSON file isn't a v1 export, so the job can say so in the user's words. */
export class NotAnExportError extends Error {
  constructor() {
    super('The file is not a Thunderbolt export.')
    this.name = 'NotAnExportError'
  }
}

/**
 * Why an import was refused or failed, translated now. A format or parse error keeps its own (English) detail, as
 * before; anything else, a failed database write included, gets the generic message, because a query error names
 * the values it tried to write, which may be saved keys.
 */
export const describeImportError = (error: unknown, appName: string, formatters: Formatters): string => {
  console.error('Failed to import data:', loggableError(error))
  if (error instanceof NotAnExportError) {
    return i18n._(msg`Select a ${appName} backup or a ChatGPT ZIP or conversations JSON export.`)
  }
  if (error instanceof ArchiveImportError) {
    const size = formatters.fileSize(error.bytesShort ?? 0)
    switch (error.code) {
      case 'incomplete':
        return i18n._(msg`This file is incomplete. It may not have finished saving or downloading.`)
      case 'not_an_export':
        return i18n._(msg`Select a ${appName} backup or a ChatGPT ZIP or conversations JSON export.`)
      case 'newer_version':
        return i18n._(msg`This file was made by a newer version of ${appName}. Update the app, then try again.`)
      case 'unsafe':
        return i18n._(msg`This file holds something an export never contains, so it wasn't imported.`)
      case 'no_space':
        return i18n._(msg`There isn't enough free space to import this file. Free up ${size}, then try again.`)
    }
  }
  if (error instanceof ConversationImportError) {
    return describeConversationImportError(error, appName)
  }
  return error instanceof ImportFormatError || error instanceof SyntaxError
    ? error.message
    : i18n._(msg`Failed to import data.`)
}

/** Translated copy for each reason a conversation export (ChatGPT ZIP or JSON) was refused. */
const describeConversationImportError = (error: ConversationImportError, appName: string): string => {
  const { reason } = error
  switch (reason.code) {
    case 'no_file':
      return i18n._(msg`Choose an import file.`)
    case 'mixed_selection':
      return i18n._(msg`Choose one ZIP archive, or select only conversation JSON files.`)
    case 'unsupported_selection':
      return i18n._(msg`Select conversation JSON files from one supported provider.`)
    case 'selection_too_large':
      return i18n._(msg`The selected JSON files exceed the 200 MB import limit. Select fewer files.`)
    case 'archive_no_conversations':
      return i18n._(
        msg`No supported conversations JSON files were found in this ZIP. Choose your ChatGPT data export or a ${appName} backup.`,
      )
    case 'archive_multiple_providers':
      return i18n._(msg`The ZIP contains exports from multiple providers. Import one provider at a time.`)
    case 'archive_too_large':
      return i18n._(
        msg`Conversation JSON exceeds the 200 MB import limit. Extract the ZIP and import fewer conversation files at a time.`,
      )
    case 'archive_duplicate_filenames':
      return i18n._(msg`The ZIP contains duplicate conversation filenames.`)
    case 'archive_unparseable_entry':
      return i18n._(msg`Could not parse "${reason.filename}" in the ZIP as JSON.`)
    case 'archive_invalid_conversations':
      return i18n._(msg`The ZIP does not contain valid conversations for the detected provider.`)
    case 'archive_damaged':
      return i18n._(
        msg`The ZIP is damaged, encrypted, or exceeds the import size limit. Download a fresh export or extract its conversation JSON files.`,
      )
    case 'not_a_conversations_file':
      return i18n._(msg`Select the conversations JSON files from your ChatGPT export.`)
    case 'missing_mapping':
      return i18n._(msg`Conversation ${reason.conversation} is missing its message mapping.`)
    case 'duplicate_conversations':
      return i18n._(msg`The selected files contain duplicate ChatGPT conversations. Select each export part only once.`)
    case 'invalid_node':
      return i18n._(msg`The ChatGPT export contains an invalid message node.`)
    case 'cyclic_tree':
      return i18n._(msg`The ChatGPT export contains a cyclic message tree.`)
    case 'missing_node':
      return i18n._(msg`The ChatGPT export references a missing message node.`)
    case 'no_messages':
      return i18n._(msg`No readable user or assistant messages were found in this export.`)
  }
}
