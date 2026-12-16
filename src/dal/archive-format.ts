/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The backup archive (schema version 2): its entry names, limits and schemas. Pure, with no I/O. See
 * `docs/internals/architecture/export-format.md`.
 */

import { isPlainTextMime, resolveTextMimeType, xlsmMime } from '@/files/transformers'
import { acceptedAttachmentMimeTypes } from '@/lib/attachments'
import { maxRawLength, safeFileNameString } from '@/lib/safe-file-name'
import { z } from 'zod'
import { exportFormat } from './export'

export const archiveSchemaVersion = 2

const mib = 1024 * 1024

/**
 * The bounds on an archive's contents. The archive as a whole has no size limit, and no row, part or file index is
 * capped: each is read a line at a time. A single file is read into one Blob, which WebKit can't hold past 2 GiB, so
 * a file over `fileBytes` isn't restored. The app never creates one that big.
 */
export type ArchiveLimits = {
  /** Largest `manifest.json` the importer reads into memory. The exporter writes a few hundred bytes. */
  manifestBytes: number
  /** The exporter starts a new part before a row would take the current one past this; a larger row gets its own. */
  partTargetBytes: number
  /** Largest single file the importer restores. */
  fileBytes: number
  /** Rows written per import transaction, at most… */
  rowBatchSize: number
  /** …and at most about this much of their text, in UTF-16 code units. */
  batchBytes: number
}

export const archiveLimits: ArchiveLimits = {
  manifestBytes: 1 * mib,
  fileBytes: 512 * mib,
  partTargetBytes: 16 * mib,
  rowBatchSize: 1_000,
  batchBytes: 16 * mib,
}

export const manifestEntryName = 'manifest.json'
export const fileIndexEntryName = 'files.jsonl'

/** `rows/<table>/<nnnnnn>.jsonl`, numbered from 1. */
export const rowPartName = (table: string, index: number): string =>
  `rows/${table}/${String(index).padStart(6, '0')}.jsonl`

/** `files/<uuid>`. */
export const fileEntryName = (id: string): string => `files/${id}`

export type ArchiveEntryName =
  | { type: 'manifest' }
  | { type: 'fileIndex' }
  | { type: 'rows'; table: string; index: number }
  | { type: 'file'; id: string }

const rowPartPattern = /^rows\/([a-z][a-z0-9_]{0,62})\/(\d{6})\.jsonl$/
const fileEntryPattern = /^files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** What an entry name stands for, or null when an export never writes that name. */
export const classifyEntryName = (name: string): ArchiveEntryName | null => {
  if (name === manifestEntryName) {
    return { type: 'manifest' }
  }
  if (name === fileIndexEntryName) {
    return { type: 'fileIndex' }
  }
  const rows = rowPartPattern.exec(name)
  if (rows) {
    return { type: 'rows', table: rows[1], index: Number(rows[2]) }
  }
  const file = fileEntryPattern.exec(name)
  return file ? { type: 'file', id: file[1] } : null
}

export const archiveManifest = z.object({
  format: z.literal(exportFormat),
  schemaVersion: z.number().int(),
  exportedAt: z.string(),
  user: z.unknown(),
  kind: z.unknown().optional(),
  attachments: z.unknown().optional(),
})

export type ArchiveManifest = z.infer<typeof archiveManifest>

/** The manifest's `attachments` value when the export left every attachment out. Absent means they were included. */
export const attachmentsExcluded = 'excluded'

/** Whether the archive was made without attachments, so its files are absent on purpose. */
export const isMadeWithoutAttachments = (manifest: ArchiveManifest): boolean =>
  manifest.attachments === attachmentsExcluded

/** A row as an archive part holds it: one JSON line. */
export const rowLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`

const encoder = new TextEncoder()

/** The UTF-8 size of `text` in bytes. */
export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength

/**
 * Longest `filename` a file record may hold, in UTF-16 code units: the most of a raw name the app reads anywhere (see
 * `safe-file-name.ts`). Every name the app stores is well under it, at most a few hundred: what the operating system
 * allows a picked file, a few more once an image is re-encoded as WebP, and about 200 for the office tool's. It's a
 * format rule; what keeps a crafted index from filling memory is that a record keeps only the name it's restored
 * under.
 */
export const maxRecordFileNameLength = maxRawLength

/**
 * Longest `mimeType` a file record may hold. RFC 6838 allows 127 characters each for the type and the subtype; the
 * rest is room for parameters. Every type the app stores is one of its own short constants.
 */
export const maxRecordMimeTypeLength = 1024

export const archiveFileRecord = z.object({
  id: z.uuid(),
  filename: z.string().max(maxRecordFileNameLength),
  mimeType: z.string().max(maxRecordMimeTypeLength),
  size: z.number().int().nonnegative(),
  createdAt: z.number().refine(Number.isFinite),
})

export type ArchiveFileRecord = z.infer<typeof archiveFileRecord>

export type ArchiveErrorCode = 'incomplete' | 'not_an_export' | 'newer_version' | 'unsafe' | 'no_space'

/**
 * An archive the importer refuses. The UI maps only `code`; the message is English detail for the console.
 * `bytesShort` says how much more space a `no_space` import needs.
 */
export class ArchiveImportError extends Error {
  readonly code: ArchiveErrorCode
  readonly bytesShort?: number

  constructor(code: ArchiveErrorCode, message: string, options?: ErrorOptions & { bytesShort?: number }) {
    super(message, options)
    this.name = 'ArchiveImportError'
    this.code = code
    this.bytesShort = options?.bytesShort
  }
}

/**
 * What the composer accepts, plus the macro-enabled workbooks the office tool can save, each mapped to itself so a
 * lookup returns the app's own string rather than one taken from the file.
 */
const restorableMimeTypes: ReadonlyMap<string, string> = new Map(
  [...acceptedAttachmentMimeTypes, xlsmMime].map((type) => [type, type]),
)

/**
 * The MIME type a restored file is stored under. It resolves the type as the composer does; an allowlisted result
 * passes, any other text type (text/html included) becomes `text/plain` so nothing renders as markup, and anything
 * else becomes `application/octet-stream`. The result is always one of the app's own constants.
 */
export const restorableMimeType = (filename: string, mimeType: string): string => {
  const resolved = resolveTextMimeType(filename, mimeType)
  return restorableMimeTypes.get(resolved) ?? (isPlainTextMime(resolved) ? 'text/plain' : 'application/octet-stream')
}

const maxFileNameLength = 255

/** The filename a restored file is stored under: made safe (never empty), at most 255 characters. */
export const restorableFileName = (filename: string): string =>
  [...safeFileNameString(filename)].slice(0, maxFileNameLength).join('')
