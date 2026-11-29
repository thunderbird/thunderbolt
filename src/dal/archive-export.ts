/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getAttachment, type StoredFile } from '@/lib/file-blob-storage'
import type { SaveSink } from '@/lib/save-sink'
import { createZipWriter, type ZipArchiveWriter } from '@/lib/zip'
import { partsFileIds } from '@/office/file-refs'
import {
  archiveLimits,
  archiveSchemaVersion,
  fileEntryName,
  fileIndexEntryName,
  manifestEntryName,
  rowPartName,
  type ArchiveFileRecord,
} from './archive-format'
import { chatExportKind, exportFormat, type UserDataExport } from './export'
import { countExportRows, forEachExportRowPage, type ExportScope, type RowPage } from './export-rows'

export type ArchiveExportProgress = { phase: 'rows' | 'files' | 'finishing'; done: number; total: number }

export type ArchiveExportResult = {
  /** The name the file was saved under. */
  name: string
  /** Attachments written into the archive. */
  files: number
  /** Attachments the rows refer to that weren't on this device. */
  missingFiles: number
  /** What else the archive holds, for the result view: its chats and messages, and its size in bytes. */
  stats: { chats: number; messages: number; bytes: number }
}

export type ArchiveExportDeps = {
  getAttachment: (id: string) => Promise<StoredFile | null>
  /** The part size to aim for, in UTF-8 bytes. Tests make it small. */
  limits: { partTargetBytes: number }
}

const defaultDeps: ArchiveExportDeps = { getAttachment, limits: archiveLimits }

const encoder = new TextEncoder()

/**
 * Collects one table's lines into parts of about `partTargetBytes`, and writes each part when it's full. A row larger
 * than that gets a part of its own: rows aren't capped, since the importer reads parts a line at a time.
 */
const createPartWriter = ({
  zip,
  signal,
  partTargetBytes,
}: ArchiveExportDeps['limits'] & { zip: ZipArchiveWriter; signal: AbortSignal }) => {
  const state = { table: '', lines: [] as string[], bytes: 0, index: 0 }

  const flush = async () => {
    if (state.lines.length === 0) {
      return
    }
    state.index += 1
    signal.throwIfAborted()
    await zip.addText(rowPartName(state.table, state.index), state.lines.join(''))
    state.lines = []
    state.bytes = 0
  }

  const addRow = async (table: string, row: Record<string, unknown>) => {
    if (table !== state.table) {
      await flush()
      state.table = table
      state.index = 0
    }
    const line = `${JSON.stringify(row)}\n`
    const bytes = encoder.encode(line).byteLength
    if (state.bytes + bytes > partTargetBytes) {
      await flush()
    }
    state.lines.push(line)
    state.bytes += bytes
  }

  return { addRow, flush }
}

/**
 * Streams a backup archive into `sink`: the manifest first, then each table's rows as JSON Lines parts, then the
 * attachments the messages refer to (stored as they are, one at a time) and their index. Attachments no message
 * refers to are left out; referenced ones missing from this device are counted. Any failure, an abort included,
 * discards the partial file and rethrows. An abort also marks the sink aborted at once, so the next chunk fails.
 */
export const exportArchive = async (
  db: AnyDrizzleDatabase,
  scope: ExportScope,
  attributedTo: UserDataExport['user'],
  sink: SaveSink,
  report: (progress: ArchiveExportProgress) => void,
  signal: AbortSignal,
  deps: ArchiveExportDeps = defaultDeps,
): Promise<ArchiveExportResult> => {
  const abortSink = () => void sink.abort()
  signal.addEventListener('abort', abortSink, { once: true })
  try {
    signal.throwIfAborted()
    const exportedAt = new Date()
    // Counts the archive's bytes on their way to the sink.
    const sinkWriter = sink.writable.getWriter()
    const written = { bytes: 0, chats: 0, messages: 0 }
    const counted = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        written.bytes += chunk.byteLength
        await sinkWriter.write(chunk)
      },
    })
    const zip = createZipWriter(counted, exportedAt)
    const manifest = {
      format: exportFormat,
      schemaVersion: archiveSchemaVersion,
      exportedAt: exportedAt.toISOString(),
      user: { id: attributedTo.id, email: attributedTo.email },
      ...(scope.kind === 'chat' ? { kind: chatExportKind } : {}),
    }
    await zip.addText(manifestEntryName, JSON.stringify(manifest))

    const totalRows = await countExportRows(db, scope)
    const parts = createPartWriter({ ...deps.limits, zip, signal })
    const fileIds = new Set<string>()
    const rowsDone = { count: 0 }
    report({ phase: 'rows', done: 0, total: totalRows })
    await forEachExportRowPage(db, scope, async ({ table, rows }: RowPage) => {
      signal.throwIfAborted()
      for (const row of rows) {
        await parts.addRow(table, row)
        if (table === 'chat_messages') {
          partsFileIds(row.parts).forEach((id) => fileIds.add(id))
        }
      }
      if (table === 'chat_threads') {
        written.chats += rows.length
      } else if (table === 'chat_messages') {
        written.messages += rows.length
      }
      rowsDone.count += rows.length
      report({ phase: 'rows', done: rowsDone.count, total: Math.max(totalRows, rowsDone.count) })
    })
    await parts.flush()

    const ids = [...fileIds].sort()
    const records: ArchiveFileRecord[] = []
    report({ phase: 'files', done: 0, total: ids.length })
    for (const [index, id] of ids.entries()) {
      signal.throwIfAborted()
      const file = await deps.getAttachment(id)
      if (file) {
        await zip.addBlob(fileEntryName(id), file.blob)
        records.push({
          id,
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.blob.size,
          createdAt: file.createdAt,
        })
      }
      report({ phase: 'files', done: index + 1, total: ids.length })
    }
    await zip.addText(fileIndexEntryName, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
    await zip.close()
    sinkWriter.releaseLock()
    signal.throwIfAborted()
    // From here the file is being handed over, so a cancel no longer discards it.
    signal.removeEventListener('abort', abortSink)
    report({ phase: 'finishing', done: 0, total: 0 })
    return {
      name: await sink.finish(),
      files: records.length,
      missingFiles: ids.length - records.length,
      stats: { chats: written.chats, messages: written.messages, bytes: written.bytes },
    }
  } catch (error) {
    await sink.abort()
    throw signal.aborted ? signal.reason : error
  } finally {
    signal.removeEventListener('abort', abortSink)
  }
}
