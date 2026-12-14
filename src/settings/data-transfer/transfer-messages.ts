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
  return error instanceof ImportFormatError || error instanceof SyntaxError || error instanceof ConversationImportError
    ? error.message
    : i18n._(msg`Failed to import data.`)
}
