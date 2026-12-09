/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { attachmentSizes } from '@/lib/file-blob-storage'
import { partsFileIds } from '@/office/file-refs'
import { archiveLimits, fileEntryName, rowLine, rowPartName, utf8Bytes } from './archive-format'
import { forEachExportRowPage, type ExportScope } from './export-rows'

/** What an export of a scope can take at most, in bytes: the rows, and the attachments on this device they refer to. */
export type ArchiveEstimate = { rowBytes: number; fileBytes: number }

/**
 * Room for one zip entry's headers (local, data descriptor and central directory, with their zip64 and timestamp
 * extras), its name not included.
 */
const entryHeaderBytes = 256

/** Room for the manifest, the file index's own entry and the end of the central directory. */
const archiveOverheadBytes = 4096

/**
 * Room for one attachment besides its bytes and the two copies of its entry name: its entry's headers, and its line in
 * the file index, whose filename isn't read here (it lives in the record, next to the bytes) and is at most 255 code
 * points.
 */
export const perFileOverheadBytes = entryHeaderBytes + 1536

/** What deflate can add to `bytes` of text it can't shrink: a few bytes per stored block, and the stream's end. */
const deflateSlack = (bytes: number): number => Math.ceil(bytes / 16_384) * 5 + 16

/**
 * Bounds the size of an export before it runs. It reads the rows the export would write, measures each line and each
 * part as the part writer does, and sums the stored sizes of the attachments its messages refer to without loading
 * their bytes. Rows are counted before compression, and every entry's headers are counted generously, so the saved
 * file is never larger, and usually smaller by what deflate saves on the rows. Aborting `signal` stops it between pages.
 */
export const estimateArchive = async (
  db: AnyDrizzleDatabase,
  scope: ExportScope,
  signal: AbortSignal,
): Promise<ArchiveEstimate> => {
  const fileIds = new Set<string>()
  const part = { table: '', index: 0, bytes: 0 }
  const rowBytes = { total: archiveOverheadBytes }
  const closePart = () => {
    if (part.bytes > 0) {
      rowBytes.total +=
        part.bytes + deflateSlack(part.bytes) + entryHeaderBytes + 2 * utf8Bytes(rowPartName(part.table, part.index))
    }
    part.bytes = 0
  }
  await forEachExportRowPage(db, scope, async ({ table, rows }) => {
    signal.throwIfAborted()
    for (const row of rows) {
      if (table !== part.table) {
        closePart()
        part.table = table
        part.index = 0
      }
      const bytes = utf8Bytes(rowLine(row))
      if (part.bytes === 0 || part.bytes + bytes > archiveLimits.partTargetBytes) {
        closePart()
        part.index += 1
      }
      part.bytes += bytes
      if (table === 'chat_messages') {
        partsFileIds(row.parts).forEach((id) => fileIds.add(id))
      }
    }
  })
  closePart()
  signal.throwIfAborted()
  const sizes = await attachmentSizes(fileIds)
  return {
    rowBytes: rowBytes.total,
    fileBytes: [...sizes].reduce(
      (sum, [id, size]) => sum + size + perFileOverheadBytes + 2 * utf8Bytes(fileEntryName(id)),
      0,
    ),
  }
}
