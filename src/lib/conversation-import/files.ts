/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { archiveLimits, restorableFileName } from '@/dal/archive-format'
import { resolveTextMimeType } from '@/files/transformers'
import { acceptedAttachmentMimeTypes } from '@/lib/attachments'
import { baseName, binaryMimeType } from '@/lib/file-types'
import type { ZipEntry } from '@/lib/zip'
import type { ConversationImportAdapter, ImportedAttachment } from './types'

/** A file in the export's ZIP that the import copies into this device's attachment store. */
export type ConversationFile = {
  /** The ZIP entry's full name, used to find it again when the import is confirmed. */
  entryName: string
  filename: string
  mimeType: string
  size: number
}

/** A {@link ConversationFile} under the local id its messages refer to. */
export type ConversationFileTarget = ConversationFile & { id: string }

/** The files a confirmed import stores, and the ZIP it reads them from. */
export type ConversationFilePlan = { archive: File; targets: ConversationFileTarget[]; bytes: number }

/** Looks up the file behind a message's attachment, or null when the export doesn't hold one the app can store. */
export type ConversationFileSource = (attachment: ImportedAttachment) => ConversationFile | null

/** The declared type when the app accepts it, else the one the entry's extension implies, else null. */
const storableMimeType = (declared: string | null, entryName: string): string | null =>
  [declared?.toLowerCase(), binaryMimeType(entryName) ?? resolveTextMimeType(baseName(entryName), '')].find(
    (mimeType): mimeType is string => !!mimeType && acceptedAttachmentMimeTypes.has(mimeType),
  ) ?? null

/** The recorded name, or the entry's own name without the `<id>-` prefix exports put in front of it. */
const exportedName = (attachment: ImportedAttachment, entryName: string): string => {
  const recorded = attachment.filename && baseName(attachment.filename.replaceAll('\\', '/')).trim()
  if (recorded) {
    return recorded
  }
  const name = baseName(entryName)
  const prefix = `${attachment.sourceId}-`
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name
}

/**
 * The name the file is stored and synced under. Both sources come from the export, so it's made safe and bounded the
 * way a restored backup file's name is.
 */
const displayName = (attachment: ImportedAttachment, entryName: string): string =>
  restorableFileName(exportedName(attachment, entryName))

/**
 * Index a ZIP's files by the provider id each holds, so messages can find theirs. A file the app can't store — an
 * unsupported type, empty, or over the backup size cap — resolves to null, like one the export left out.
 */
export const createZipFileSource = (
  entries: readonly ZipEntry[],
  adapter: ConversationImportAdapter,
  maxFileBytes = archiveLimits.fileBytes,
): ConversationFileSource => {
  const byId = new Map<string, ZipEntry>()
  for (const entry of entries) {
    const id = entry.directory ? null : adapter.archiveFileId?.(entry.filename)
    if (id && !byId.has(id)) {
      byId.set(id, entry)
    }
  }
  return (attachment) => {
    const entry = byId.get(attachment.sourceId)
    if (!entry) {
      return null
    }
    const size = entry.uncompressedSize
    const mimeType = storableMimeType(attachment.mimeType, entry.filename)
    if (!mimeType || !Number.isSafeInteger(size) || size <= 0 || size > maxFileBytes) {
      return null
    }
    return { entryName: entry.filename, filename: displayName(attachment, entry.filename), mimeType, size }
  }
}
