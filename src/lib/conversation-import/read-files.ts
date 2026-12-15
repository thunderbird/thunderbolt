/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ArchiveImportError, manifestEntryName } from '@/dal/archive-format'
import { checkFreeSpace } from '@/dal/archive-import'
import type { ExportSummary } from '@/dal/import'
import { readImportFile, type ImportFile } from '@/lib/import-upload'
import { openZip, readEntryText, ZipStructureError } from '@/lib/zip'
import { createZipFileSource, type ConversationFilePlan } from './files'
import {
  conversationImportAdapters,
  prepareConversationImport,
  type ConversationFileCounts,
  type ConversationPayload,
} from './index'
import { ConversationImportError } from './errors'
import type { ConversationImportAdapter, ConversationImportStats } from './types'

const maxConversationBytes = 200 * 1024 * 1024

export type ConversationImportInfo = { source: string; stats: ConversationImportStats; files: ConversationFileCounts }
/** A provider export converted to the backup format, with its own summary and what the conversion kept or skipped. */
export type ConversationSelection = {
  source: 'conversations'
  payload: ConversationPayload
  summary: ExportSummary
  conversations: ConversationImportInfo
  /** The files to store before the rows; null when there are none, as for JSON picked without its ZIP. */
  files: ConversationFilePlan | null
}
type PreparedSelection = ImportFile | ConversationSelection
type PreparedConversations = NonNullable<ReturnType<typeof prepareConversationImport>>

/** Wrap a prepared conversation import as the selection the import dialog previews and confirms. */
const toSelection = (
  { payload, summary, source, stats, files, targets }: PreparedConversations,
  archive: File | null = null,
): ConversationSelection => ({
  source: 'conversations',
  payload,
  summary,
  conversations: { source, stats, files },
  files: archive && targets.length > 0 ? { archive, targets, bytes: files.bytes } : null,
})

/**
 * Open an export's ZIP, refusing one that won't open the same way at preview and at confirm: incomplete when it's cut
 * short, unsafe otherwise.
 */
export const openExportArchive = async (file: File) => {
  try {
    return await openZip(file)
  } catch (error) {
    if (error instanceof ZipStructureError) {
      throw new ArchiveImportError(error.reason === 'incomplete' ? 'incomplete' : 'unsafe', error.message, {
        cause: error,
      })
    }
    throw error
  }
}

/**
 * Read only the provider's conversation entries, including split exports in a folder, and match the files their
 * messages refer to without reading them. BlobReader leaves large attachments on disk. Both declared and actual
 * inflated JSON sizes share one budget. A native backup manifest takes precedence over provider detection.
 */
export const readConversationArchive = async (
  file: File,
  adapters: readonly ConversationImportAdapter[] = conversationImportAdapters,
  maxBytes = maxConversationBytes,
) => {
  const archive = await openExportArchive(file)
  try {
    if (archive.entries.some((entry) => entry.filename === manifestEntryName)) {
      return null
    }
    const candidates = adapters
      .map((adapter) => ({
        adapter,
        entries: archive.entries.filter((entry) => !entry.directory && adapter.acceptsArchiveEntry?.(entry.filename)),
      }))
      .filter(({ entries }) => entries.length > 0)
    if (candidates.length === 0) {
      throw new ConversationImportError(
        { code: 'archive_no_conversations' },
        'No supported conversations JSON files were found in this ZIP. Choose your ChatGPT data export or a Thunderbolt backup.',
      )
    }
    if (candidates.length > 1) {
      throw new ConversationImportError(
        { code: 'archive_multiple_providers' },
        'The ZIP contains exports from multiple providers. Import one provider at a time.',
      )
    }
    const { adapter, entries } = candidates[0]!
    const declaredBytes = entries.reduce((total, entry) => total + entry.uncompressedSize, 0)
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
      throw new ConversationImportError(
        { code: 'archive_too_large' },
        'Conversation JSON exceeds the 200 MB import limit. Extract the ZIP and import fewer conversation files at a time.',
      )
    }
    const names = new Set<string>()
    const payloads: unknown[] = []
    let remaining = maxBytes
    for (const entry of entries.sort((a, b) => a.filename.localeCompare(b.filename, 'en', { numeric: true }))) {
      if (names.has(entry.filename)) {
        throw new ConversationImportError(
          { code: 'archive_duplicate_filenames' },
          'The ZIP contains duplicate conversation filenames.',
        )
      }
      names.add(entry.filename)
      const result = await readEntryText(entry, remaining)
      remaining -= result.bytes
      try {
        payloads.push(JSON.parse(result.text))
      } catch {
        throw new ConversationImportError(
          { code: 'archive_unparseable_entry', filename: entry.filename },
          `Could not parse "${entry.filename}" in the ZIP as JSON.`,
        )
      }
    }
    const prepared = prepareConversationImport(payloads, [adapter], () => createZipFileSource(archive.entries, adapter))
    if (!prepared) {
      throw new ConversationImportError(
        { code: 'archive_invalid_conversations' },
        'The ZIP does not contain valid conversations for the detected provider.',
      )
    }
    // Room for the files, and for what writing the rows adds.
    await checkFreeSpace(prepared.files.bytes + declaredBytes * 2)
    return prepared
  } catch (error) {
    if (error instanceof ZipStructureError) {
      throw new ConversationImportError(
        { code: 'archive_damaged' },
        'The ZIP is damaged, encrypted, or exceeds the import size limit. Download a fresh export or extract its conversation JSON files.',
      )
    }
    throw error
  } finally {
    await archive.close()
  }
}

/** Prepare JSON or one ZIP for the existing preview/job flow without writing to the database. */
export const readImportSelection = async (files: readonly File[]): Promise<PreparedSelection> => {
  if (!files.length) {
    throw new ConversationImportError({ code: 'no_file' }, 'Choose an import file.')
  }
  if (files.length === 1) {
    const picked = await readImportFile(files[0]!)
    if (picked.source === 'archive') {
      const converted = await readConversationArchive(picked.file)
      return converted ? toSelection(converted, picked.file) : picked
    }
    const converted = prepareConversationImport([picked.payload])
    return converted ? toSelection(converted) : picked
  }
  if (files.reduce((total, file) => total + file.size, 0) > maxConversationBytes) {
    throw new ConversationImportError(
      { code: 'selection_too_large' },
      'The selected JSON files exceed the 200 MB import limit. Select fewer files.',
    )
  }
  const payloads: unknown[] = []
  for (const file of files) {
    const picked = await readImportFile(file)
    if (picked.source === 'archive') {
      throw new ConversationImportError(
        { code: 'mixed_selection' },
        'Choose one ZIP archive, or select only conversation JSON files.',
      )
    }
    payloads.push(picked.payload)
  }
  const converted = prepareConversationImport(payloads)
  if (!converted) {
    throw new ConversationImportError(
      { code: 'unsupported_selection' },
      'Select conversation JSON files from one supported provider.',
    )
  }
  return toSelection(converted)
}
