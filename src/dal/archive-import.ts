/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Reads a backup archive (schema version 2). The archive is untrusted: {@link inspectArchive} checks it before the
 * confirm dialog opens, without writing, and {@link importArchive} restores the files first, then the rows in
 * batches. Both read the archive a line or a file at a time, so neither holds the rows of a backup or a chat. See
 * `docs/internals/architecture/export-format.md`.
 */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { hasAttachment, putAttachment, storedAttachmentIds, type StoredFile } from '@/lib/file-blob-storage'
import { forEachEntryLine, openZip, readEntryBlob, readEntryBytes, ZipStructureError, type ZipEntry } from '@/lib/zip'
import { isRecord } from '@/lib/utils'
import { partsFileIds } from '@/office/file-refs'
import {
  archiveFileRecord,
  archiveLimits,
  archiveManifest,
  archiveSchemaVersion,
  ArchiveImportError,
  classifyEntryName,
  fileEntryName,
  manifestEntryName,
  restorableFileName,
  restorableMimeType,
  type ArchiveFileRecord,
  type ArchiveLimits,
  type ArchiveManifest,
} from './archive-format'
import { chatTables, createChatCheck, createChatRekey, isChatTable, ownedFileId } from './chat-import'
import { bindCredentialDestinations } from './credential-destinations'
import { chatExportKind, exportFormat } from './export'
import {
  buildExportSummary,
  checkImportRow,
  importOwnerKey,
  importRowBatch,
  isSameAccount,
  type ExportSummary,
  type ImportingUser,
} from './import'
import { createSensitiveSummary } from './sensitive-summary'
import { importTableOrder, isIncludedTableName, type IncludedTableName } from './table-specs'

/** A file to write: its record in the archive and the id it's stored under here. */
type FileTarget = { record: ArchiveFileRecord; target: string }

/** What {@link inspectArchive} validated, which {@link importArchive} acts on. */
type ArchivePlan = {
  /** Every entry's name and sizes, to tell whether the file changed between inspect and import. */
  entries: Array<{ name: string; compressedSize: number; uncompressedSize: number }>
  /** The row parts to read, per table, in import order. */
  parts: Array<{ table: IncludedTableName; names: string[] }>
  totalRows: number
  /** Files referenced, in the archive, and not on this device when inspected. */
  fileTargets: FileTarget[]
  /**
   * For a single chat: whether it imports as a copy, and the owner key the copy's ids (and its files') were derived
   * for at inspect time. Null for a full backup.
   */
  chat: { isCopy: boolean; ownerKey: string } | null
}

export type ArchivePreview = {
  file: File
  manifest: ArchiveManifest
  summary: ExportSummary
  files: {
    /** Attachments the import will write. */
    toRestore: number
    /** Their total size. */
    bytes: number
    /** Attachments already on this device, which are kept as they are. */
    alreadyPresent: number
    /** Attachments the rows refer to that neither the archive nor this device holds. */
    missing: number
  }
  /** Tables in the archive that the import doesn't read. */
  ignoredTableNames: string[]
  plan: ArchivePlan
}

export type ArchiveImportResult = {
  tables: Partial<Record<IncludedTableName, { upserted: number }>>
  ignoredTableNames: string[]
  files: { restored: number; alreadyPresent: number; missing: number }
  /** True when the user stopped the import partway. Importing the same file again finishes it. */
  stopped: boolean
  /** Saved provider keys left out because their connection was missing or didn't match, or the key couldn't be read. */
  skippedSecrets: number
}

export type ArchiveImportProgress = { phase: 'files' | 'rows'; done: number; total: number }

export type ArchiveImportOptions = {
  report: (progress: ArchiveImportProgress) => void
  stopRequested: () => boolean
}

/** The attachment store, storage estimate and limits the importer uses, so tests can replace any of them. */
export type ArchiveImportDeps = {
  hasAttachment: (id: string) => Promise<boolean>
  putAttachment: (file: StoredFile) => Promise<void>
  storedAttachmentIds: (ids: readonly string[]) => Promise<Set<string>>
  estimate: () => Promise<StorageEstimate | undefined>
  limits: ArchiveLimits
}

const defaultDeps: ArchiveImportDeps = {
  hasAttachment,
  putAttachment,
  storedAttachmentIds,
  estimate: async () =>
    typeof navigator !== 'undefined' && navigator.storage?.estimate ? navigator.storage.estimate() : undefined,
  limits: archiveLimits,
}

const unsafe = (message: string, cause?: unknown) => new ArchiveImportError('unsafe', message, { cause })

/** zip.js's structure errors in the importer's words; anything else as it is. */
const fromZipError = (error: unknown): unknown => {
  if (!(error instanceof ZipStructureError)) {
    return error
  }
  return error.reason === 'incomplete'
    ? new ArchiveImportError('incomplete', error.message, { cause: error })
    : unsafe(error.message, error)
}

const parseLine = (line: string, entryName: string): unknown => {
  try {
    return JSON.parse(line)
  } catch {
    // The parser's message quotes the input, which may be a saved key.
    throw unsafe(`${entryName} holds a line that isn't JSON.`)
  }
}

type CheckedEntries = {
  manifest: ZipEntry
  fileIndex: ZipEntry | null
  parts: Map<string, ZipEntry[]>
  files: Map<string, ZipEntry>
}

/**
 * Accepts only the entries an export writes: files stored as they are, and a manifest within its cap. Parts, files and
 * the file index have no size cap, since each is read a line or a file at a time.
 */
const checkEntries = (entries: ZipEntry[], limits: ArchiveLimits): CheckedEntries => {
  const manifest = entries.find(({ filename }) => filename === manifestEntryName)
  // Any other ZIP is simply not an export, which reads better than calling it unsafe.
  if (!manifest) {
    throw new ArchiveImportError('not_an_export', 'The archive has no manifest.')
  }
  const names = new Set<string>()
  const checked: CheckedEntries = { manifest, fileIndex: null, parts: new Map(), files: new Map() }
  const partIndexes = new Map<ZipEntry, number>()
  for (const entry of entries) {
    const name = entry.filename
    const kind = classifyEntryName(name)
    if (entry.directory || !kind || names.has(name)) {
      throw unsafe(`The archive holds an unexpected entry: ${name}.`)
    }
    names.add(name)
    if (entry.encrypted || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) {
      throw unsafe(`${name} is encrypted or compressed with an unknown method.`)
    }
    if (kind.type === 'file') {
      if (entry.compressionMethod !== 0 || entry.compressedSize !== entry.uncompressedSize) {
        throw unsafe(`${name} is compressed.`)
      }
      checked.files.set(kind.id, entry)
      continue
    }
    if (kind.type === 'manifest' && entry.uncompressedSize > limits.manifestBytes) {
      throw unsafe(`${name} is too large.`)
    }
    if (kind.type === 'fileIndex') {
      checked.fileIndex = entry
    } else if (kind.type === 'rows') {
      partIndexes.set(entry, kind.index)
      checked.parts.set(kind.table, [...(checked.parts.get(kind.table) ?? []), entry])
    }
  }
  checked.parts.forEach((parts) =>
    parts.sort((a, b) => (partIndexes.get(a) as number) - (partIndexes.get(b) as number)),
  )
  return checked
}

/** A table's parts, for a table {@link checkEntries} found parts of. */
const partsOf = (checked: CheckedEntries, table: string): ZipEntry[] => checked.parts.get(table) as ZipEntry[]

const readManifest = async (entry: ZipEntry): Promise<ArchiveManifest> => {
  const bytes = await readEntryBytes(entry)
  const value: unknown = (() => {
    try {
      return JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      throw new ArchiveImportError('not_an_export', 'The manifest is not JSON.')
    }
  })()
  if (!isRecord(value) || value.format !== exportFormat) {
    throw new ArchiveImportError('not_an_export', 'The manifest names another format.')
  }
  if (typeof value.schemaVersion === 'number' && value.schemaVersion > archiveSchemaVersion) {
    throw new ArchiveImportError('newer_version', `The archive is schema version ${value.schemaVersion}.`)
  }
  const manifest = archiveManifest.safeParse(value)
  if (!manifest.success || manifest.data.schemaVersion !== archiveSchemaVersion) {
    throw new ArchiveImportError('not_an_export', 'The manifest is not a version 2 manifest.')
  }
  if (manifest.data.kind !== undefined && manifest.data.kind !== chatExportKind) {
    throw new ArchiveImportError('newer_version', 'The archive is of an unknown kind.')
  }
  return manifest.data
}

/** Refuses an import of `needed` bytes that the free storage can't hold. Skipped where there's no estimate. */
const checkFreeSpace = async (needed: number, deps: ArchiveImportDeps): Promise<void> => {
  const estimate = await deps.estimate()
  if (estimate?.quota === undefined || estimate.usage === undefined) {
    return
  }
  const available = estimate.quota - estimate.usage
  if (needed > available) {
    const bytesShort = needed - available
    throw new ArchiveImportError('no_space', `The import needs ${bytesShort} more bytes.`, { bytesShort })
  }
}

/** How many references to files outside the archive are looked up on this device at once. */
const referenceLookupBatch = 1_000

/**
 * Sorts the files the rows refer to as they stream past, holding only what's bounded: the references the archive's
 * index lists (no more than its entries), and of the rest only the ones this device stores. References to files
 * neither has are counted, de-duplicated up to `maxMissing` of them. A copied chat's files are looked up under the
 * copy's ids.
 */
const createFileReferences = (
  records: Map<string, ArchiveFileRecord>,
  targetFor: (id: string) => string,
  deps: ArchiveImportDeps,
  maxMissing: number,
) => {
  const inArchive = new Set<string>()
  const present = new Set<string>()
  const missing = new Set<string>()
  const pending = new Set<string>()
  const overflow = { missing: 0 }
  const lookUp = async () => {
    const stored = await deps.storedAttachmentIds([...pending].map(targetFor))
    pending.forEach((id) => {
      if (stored.has(targetFor(id))) {
        present.add(id)
      } else if (missing.size < maxMissing) {
        missing.add(id)
      } else {
        overflow.missing += 1
      }
    })
    pending.clear()
  }
  return {
    add: async (id: string) => {
      if (records.has(id)) {
        inArchive.add(id)
        return
      }
      if (present.has(id) || missing.has(id)) {
        return
      }
      pending.add(id)
      if (pending.size >= referenceLookupBatch) {
        await lookUp()
      }
    },
    result: async () => {
      await lookUp()
      return {
        inArchive: [...inArchive].sort(),
        presentOutside: present.size,
        missing: missing.size + overflow.missing,
      }
    },
  }
}

/**
 * Reads every row once and checks it as the write will: an object with a string primary key, and provider connections
 * against the routing policy. Column values are checked when they're written, and provider secrets against their
 * connection then too, once it's written; a secret that doesn't match is skipped and counted. Nothing is written here,
 * and no row is kept: a single chat keeps only what {@link createChatCheck} needs, and the file references go to
 * `references`.
 */
const prepassRows = async (
  parts: ArchivePlan['parts'],
  checked: CheckedEntries,
  isChat: boolean,
  references: ReturnType<typeof createFileReferences>,
) => {
  const counts = { rows: 0 }
  const chat = createChatCheck()
  const sensitive = createSensitiveSummary()

  for (const { table } of parts) {
    for (const entry of partsOf(checked, table)) {
      await forEachEntryLine(entry, async (line) => {
        const { row } = checkImportRow(table, parseLine(line, entry.filename))
        if (table === 'chat_messages') {
          for (const id of partsFileIds(row.parts)) {
            await references.add(id)
          }
        }
        counts.rows += 1
        if (!isChat) {
          sensitive.add(table, [row])
        } else if (isChatTable(table)) {
          chat.add(table, row)
        }
      })
    }
  }
  return { rows: counts.rows, chat: isChat ? chat.result() : null, sensitive: sensitive.result() }
}

/**
 * The archive's file records, which must match its `files/` entries one to one, by id and size. Each keeps only what
 * the file is restored under: its safe name, cut to 255 code points, and one of the app's own MIME types, never the
 * index's own strings, so a crafted index can't make the check hold more than that per file.
 */
const readFileIndex = async (checked: CheckedEntries): Promise<Map<string, ArchiveFileRecord>> => {
  const records = new Map<string, ArchiveFileRecord>()
  const { fileIndex } = checked
  if (fileIndex) {
    await forEachEntryLine(fileIndex, (line) => {
      const record = archiveFileRecord.safeParse(parseLine(line, fileIndex.filename))
      if (!record.success || records.has(record.data.id)) {
        throw unsafe('The file index holds an invalid or repeated record.')
      }
      if (checked.files.get(record.data.id)?.uncompressedSize !== record.data.size) {
        throw unsafe(`The file index and ${fileEntryName(record.data.id)} disagree.`)
      }
      const { filename, mimeType } = record.data
      records.set(record.data.id, {
        ...record.data,
        filename: restorableFileName(filename),
        mimeType: restorableMimeType(filename, mimeType),
      })
    })
  }
  if ([...checked.files.keys()].some((id) => !records.has(id))) {
    throw unsafe("The archive holds a file the index doesn't list.")
  }
  return records
}

/**
 * The files to write, of those the rows refer to and the archive holds: the ones not already on this device (kept as
 * they are).
 */
const planFileTargets = async (
  references: Awaited<ReturnType<ReturnType<typeof createFileReferences>['result']>>,
  records: Map<string, ArchiveFileRecord>,
  targetFor: (id: string) => string,
  deps: ArchiveImportDeps,
) => {
  const stored = await deps.storedAttachmentIds(references.inArchive.map(targetFor))
  const fileTargets = references.inArchive
    .filter((id) => !stored.has(targetFor(id)))
    .map((id) => ({ record: records.get(id) as ArchiveFileRecord, target: targetFor(id) }))
  return {
    fileTargets,
    alreadyPresent: references.inArchive.length - fileTargets.length + references.presentOutside,
    missing: references.missing,
  }
}

const entrySizes = (entries: ZipEntry[]): ArchivePlan['entries'] =>
  entries.map(({ filename, compressedSize, uncompressedSize }) => ({
    name: filename,
    compressedSize,
    uncompressedSize,
  }))

/**
 * Checks an archive before the confirm dialog, without writing anything: every entry name, size and compression, the
 * manifest, every row's shape (provider secrets' bindings included; column values are checked when they're written),
 * the file index, and the free space the import needs. Throws {@link ArchiveImportError} for an archive it refuses,
 * and `ImportFormatError` for an invalid row.
 */
export const inspectArchive = async (
  file: File,
  currentUser: ImportingUser,
  deps: ArchiveImportDeps = defaultDeps,
): Promise<ArchivePreview> => {
  const { limits } = deps
  const zip = await openZip(file, limits.maxEntries).catch((error: unknown) => {
    throw fromZipError(error)
  })
  try {
    const checked = checkEntries(zip.entries, limits)
    const manifest = await readManifest(checked.manifest)
    const isChat = manifest.kind === chatExportKind
    const tableNames = [...checked.parts.keys()]
    // A chat's thread is written before its messages.
    const readable = isChat
      ? chatTables.filter((name) => checked.parts.has(name))
      : importTableOrder(tableNames.filter((name): name is IncludedTableName => isIncludedTableName(name)))
    const ignoredTableNames = tableNames.filter((name) => !(readable as string[]).includes(name))
    const parts = readable.map((table) => ({ table, names: partsOf(checked, table).map(({ filename }) => filename) }))

    // Checked before any row is read: the rows must fit in storage, with room for what writing them adds.
    const rowBytes = readable
      .flatMap((table) => partsOf(checked, table))
      .reduce((sum, entry) => sum + entry.uncompressedSize, 0)
    const rowSpace = rowBytes * 2
    await checkFreeSpace(rowSpace, deps)

    // A copied chat's files are stored under the copy's ids, so they're looked up under those.
    const isCopy = isChat && !isSameAccount(manifest.user, currentUser)
    const ownerKey = importOwnerKey(currentUser)
    const targetFor = (id: string) => (isCopy ? ownedFileId(ownerKey, id) : id)
    const records = await readFileIndex(checked)
    const references = createFileReferences(records, targetFor, deps, limits.maxEntries)
    const rows = await prepassRows(parts, checked, isChat, references)
    const chatFile = rows.chat
    if (isChat && !chatFile) {
      throw unsafe('A chat archive must hold exactly one chat and only its messages.')
    }
    const chat = chatFile && { ...chatFile, isCopy }
    const files = await planFileTargets(await references.result(), records, targetFor, deps)
    const bytes = files.fileTargets.reduce((sum, { record }) => sum + record.size, 0)
    await checkFreeSpace(bytes + rowSpace, deps)

    return {
      file,
      manifest,
      summary: buildExportSummary(
        {
          totalRows: rows.rows,
          exportedAt: manifest.exportedAt,
          user: manifest.user,
          chat,
          sensitive: isChat ? null : rows.sensitive,
        },
        currentUser,
      ),
      files: {
        toRestore: files.fileTargets.length,
        bytes,
        alreadyPresent: files.alreadyPresent,
        missing: files.missing,
      },
      ignoredTableNames,
      plan: {
        entries: entrySizes(zip.entries),
        parts,
        totalRows: rows.rows,
        fileTargets: files.fileTargets,
        chat: chat && { isCopy: chat.isCopy, ownerKey },
      },
    }
  } catch (error) {
    throw fromZipError(error)
  } finally {
    await zip.close()
  }
}

/** Thrown from inside a reader to stop between steps. */
class StopRequestedError extends Error {}

/** Writes the planned files, one at a time, never over one stored since the check. */
const restoreFiles = async (
  plan: ArchivePlan,
  entries: Map<string, ZipEntry>,
  files: ArchiveImportResult['files'],
  options: ArchiveImportOptions,
  deps: ArchiveImportDeps,
): Promise<void> => {
  for (const [index, { record, target }] of plan.fileTargets.entries()) {
    if (options.stopRequested()) {
      throw new StopRequestedError()
    }
    if (await deps.hasAttachment(target)) {
      files.alreadyPresent += 1
    } else {
      const blob = await readEntryBlob(entries.get(fileEntryName(record.id)) as ZipEntry)
      if (blob.size !== record.size) {
        throw unsafe(`${fileEntryName(record.id)} is not the size its record says.`)
      }
      await deps.putAttachment({
        id: target,
        filename: record.filename,
        mimeType: record.mimeType,
        size: record.size,
        createdAt: record.createdAt,
        blob,
      })
      files.restored += 1
    }
    options.report({ phase: 'files', done: index + 1, total: plan.fileTargets.length })
  }
}

/**
 * Each row as it's written: a chat copied from another account under ids of its own (derived per row, so it streams
 * like any other row), anything else as it is.
 */
const rowMapperFor = (plan: ArchivePlan): ((table: IncludedTableName, row: unknown) => unknown) => {
  if (!plan.chat?.isCopy) {
    return (_table, row) => row
  }
  const rekey = createChatRekey(plan.chat.ownerKey, { renameFiles: true })
  return (table, row) => {
    if (!isRecord(row)) {
      return row
    }
    return table === 'chat_threads' ? rekey.thread(row) : rekey.message(row)
  }
}

/**
 * Streams the rows, a full backup's or a single chat's, into batches of at most `rowBatchSize` rows and about
 * `batchBytes` of text (counted in UTF-16 code units), each written in its own transaction. A stop takes effect after
 * a batch commits.
 */
const writeRowBatches = async (
  db: AnyDrizzleDatabase,
  plan: ArchivePlan,
  entries: Map<string, ZipEntry>,
  currentUser: ImportingUser,
  written: Pick<ArchiveImportResult, 'tables' | 'skippedSecrets'>,
  options: ArchiveImportOptions,
  limits: ArchiveLimits,
): Promise<void> => {
  const mapRow = rowMapperFor(plan)
  const progress = { done: 0 }
  const writeBatch = async (table: IncludedTableName, rows: unknown[]) => {
    const { upserted, skippedSecrets } = await db.transaction((tx) =>
      importRowBatch(tx, table, rows, { currentUserId: currentUser.id }),
    )
    written.skippedSecrets += skippedSecrets
    if (upserted > 0) {
      written.tables[table] = { upserted: (written.tables[table]?.upserted ?? 0) + upserted }
    }
    progress.done += rows.length
    options.report({ phase: 'rows', done: progress.done, total: plan.totalRows })
    if (options.stopRequested()) {
      throw new StopRequestedError()
    }
  }
  for (const { table, names } of plan.parts) {
    const batch = { rows: [] as unknown[], bytes: 0 }
    const flush = async () => {
      const rows = batch.rows
      batch.rows = []
      batch.bytes = 0
      await writeBatch(table, rows)
    }
    for (const name of names) {
      await forEachEntryLine(entries.get(name) as ZipEntry, async (line) => {
        batch.rows.push(mapRow(table, parseLine(line, name)))
        batch.bytes += line.length
        if (batch.rows.length >= limits.rowBatchSize || batch.bytes >= limits.batchBytes) {
          await flush()
        }
      })
    }
    if (batch.rows.length > 0) {
      await flush()
    }
  }
}

/**
 * Restores an archive {@link inspectArchive} accepted: the files first, one at a time and never over one already
 * stored, then the rows. A full backup and a single chat alike write their rows in batches, each in its own
 * transaction (a chat's thread first, then its messages), so a failure or a stop keeps what was written, and
 * importing the same file again finishes it. Credentials are re-bound around the rows even when a batch fails, and
 * the original error is rethrown.
 */
export const importArchive = async (
  db: AnyDrizzleDatabase,
  preview: ArchivePreview,
  currentUser: ImportingUser,
  options: ArchiveImportOptions,
  deps: ArchiveImportDeps = defaultDeps,
): Promise<ArchiveImportResult> => {
  const { plan } = preview
  const zip = await openZip(preview.file, deps.limits.maxEntries).catch((error: unknown) => {
    throw fromZipError(error)
  })
  const files = { restored: 0, alreadyPresent: preview.files.alreadyPresent, missing: preview.files.missing }
  const written: Pick<ArchiveImportResult, 'tables' | 'skippedSecrets'> = { tables: {}, skippedSecrets: 0 }
  const result = (stopped: boolean): ArchiveImportResult => ({
    ...written,
    ignoredTableNames: preview.ignoredTableNames,
    files,
    stopped,
  })
  try {
    if (JSON.stringify(entrySizes(zip.entries)) !== JSON.stringify(plan.entries)) {
      throw unsafe('The file changed after it was checked.')
    }
    const entries = new Map(zip.entries.map((entry) => [entry.filename, entry]))
    await restoreFiles(plan, entries, files, options, deps)

    await bindCredentialDestinations(db)
    try {
      await writeRowBatches(db, plan, entries, currentUser, written, options, deps.limits)
    } catch (error) {
      await bindCredentialDestinations(db).catch((rebindError: unknown) =>
        console.error('Failed to re-bind credentials after a failed import:', rebindError),
      )
      throw error
    }
    await bindCredentialDestinations(db)
    return result(false)
  } catch (error) {
    if (error instanceof StopRequestedError) {
      return result(true)
    }
    throw fromZipError(error)
  } finally {
    await zip.close()
  }
}
