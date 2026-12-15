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
import {
  chatTables,
  createBackupRekey,
  createChatCheck,
  createChatRekey,
  isChatTable,
  ownedFileId,
  type RowMappers,
} from './chat-import'
import { bindCredentialDestinations } from './credential-destinations'
import { chatExportKind, exportFormat } from './export'
import {
  buildExportSummary,
  checkImportRow,
  importedMemoryContent,
  importOwnerKey,
  importRowBatch,
  isOtherAccount,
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
  /** The row parts to read, per table, in import order. */
  parts: Array<{ table: IncludedTableName; names: string[] }>
  totalRows: number
  /** Files referenced, in the archive, and not on this device when inspected. */
  fileTargets: FileTarget[]
  /**
   * Set when the rows import under ids of their own (a chat from another account, or a full backup from one): the
   * owner key the ids (and the files') were derived for at inspect time. Null when the ids are kept.
   */
  copy: { kind: 'chat' | 'backup'; ownerKey: string; archiveFileIds: ReadonlySet<string> } | null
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
  /** Saved provider keys left out because their connection was missing or didn't match, or the key couldn't be read. */
  skippedSecrets: number
}

export type ArchiveImportProgress = { phase: 'files' | 'rows'; done: number; total: number }

export type ArchiveImportOptions = {
  report: (progress: ArchiveImportProgress) => void
}

/** The attachment store, storage estimate and limits the importer uses, so tests can replace any of them. */
export type ArchiveImportDeps = {
  hasAttachment: (id: string) => Promise<boolean>
  putAttachment: (file: StoredFile) => Promise<void>
  storedAttachmentIds: (ids: readonly string[]) => Promise<Set<string>>
  estimate: () => Promise<StorageEstimate | undefined>
  limits: ArchiveLimits
}

/** The browser's storage estimate, or undefined where it has none. */
export const estimateStorage = async (): Promise<StorageEstimate | undefined> =>
  typeof navigator !== 'undefined' && navigator.storage?.estimate ? navigator.storage.estimate() : undefined

const defaultDeps: ArchiveImportDeps = {
  hasAttachment,
  putAttachment,
  storedAttachmentIds,
  estimate: estimateStorage,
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
 * Accepts only the entries an export writes: files stored as they are, and a manifest within its cap. Parts and the
 * file index have no size cap, since each is read a line at a time; a file over its cap is left unrestored, not refused
 * (see {@link planFileTargets}).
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
      const tableParts = checked.parts.get(kind.table) ?? []
      tableParts.push(entry)
      checked.parts.set(kind.table, tableParts)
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

/**
 * Refuses an import of `needed` bytes that the free storage can't hold, with {@link ArchiveImportError} `no_space`.
 * Skipped where there's no estimate.
 */
export const checkFreeSpace = async (
  needed: number,
  estimateFn: ArchiveImportDeps['estimate'] = estimateStorage,
): Promise<void> => {
  const estimate = await estimateFn()
  if (estimate?.quota === undefined || estimate.usage === undefined) {
    return
  }
  const available = estimate.quota - estimate.usage
  if (needed > available) {
    const bytesShort = needed - available
    throw new ArchiveImportError('no_space', `The import needs ${bytesShort} more bytes.`, { bytesShort })
  }
}

/**
 * Sorts the files the rows refer to: those the archive's index lists, and of the rest the ones this device stores
 * and the ones neither has (missing). A copied chat's files are looked up under the copy's ids.
 */
const sortFileReferences = async (
  referenced: Set<string>,
  records: Map<string, ArchiveFileRecord>,
  targetFor: (id: string) => string,
  deps: ArchiveImportDeps,
) => {
  const inArchive = [...referenced].filter((id) => records.has(id)).sort()
  const outside = [...referenced].filter((id) => !records.has(id))
  const stored = await deps.storedAttachmentIds(outside.map(targetFor))
  const presentOutside = outside.filter((id) => stored.has(targetFor(id))).length
  return { inArchive, presentOutside, missing: outside.length - presentOutside }
}

/**
 * Reads every row once and checks it as the write will: an object with a string primary key, and provider connections
 * against the routing policy. Column values are checked when they're written, and provider secrets against their
 * connection then too, once it's written; a secret that doesn't match is skipped and counted. Nothing is written here,
 * and no row is kept: a single chat keeps only what {@link createChatCheck} needs, and the file references go to
 * `referenced`.
 */
const prepassRows = async (
  parts: ArchivePlan['parts'],
  checked: CheckedEntries,
  isChat: boolean,
  referenced: Set<string>,
) => {
  const counts = { rows: 0 }
  const chat = createChatCheck()
  const sensitive = createSensitiveSummary()
  const memoryRows: unknown[] = []

  for (const { table } of parts) {
    for (const entry of partsOf(checked, table)) {
      await forEachEntryLine(entry, async (line) => {
        const { row } = checkImportRow(table, parseLine(line, entry.filename))
        if (table === 'chat_messages') {
          partsFileIds(row.parts).forEach((id) => referenced.add(id))
        }
        counts.rows += 1
        if (!isChat) {
          sensitive.add(table, [row])
          if (table === 'settings' && row.key === 'memory_content') {
            memoryRows.push(row)
          }
        } else if (isChatTable(table)) {
          chat.add(table, row)
        }
      })
    }
  }
  return {
    rows: counts.rows,
    chat: isChat ? chat.result() : null,
    sensitive: sensitive.result(),
    memoryContent: importedMemoryContent.parse(memoryRows),
  }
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
 * they are). A file over the size cap is counted as missing instead.
 */
const planFileTargets = async (
  references: Awaited<ReturnType<typeof sortFileReferences>>,
  records: Map<string, ArchiveFileRecord>,
  targetFor: (id: string) => string,
  deps: ArchiveImportDeps,
) => {
  const stored = await deps.storedAttachmentIds(references.inArchive.map(targetFor))
  const absent = references.inArchive.filter((id) => !stored.has(targetFor(id)))
  const fits = (id: string) => (records.get(id) as ArchiveFileRecord).size <= deps.limits.fileBytes
  const fileTargets = absent
    .filter(fits)
    .map((id) => ({ record: records.get(id) as ArchiveFileRecord, target: targetFor(id) }))
  return {
    fileTargets,
    alreadyPresent: references.inArchive.length - absent.length + references.presentOutside,
    missing: references.missing + absent.length - fileTargets.length,
  }
}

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
  const zip = await openZip(file).catch((error: unknown) => {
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

    const rowBytes = readable
      .flatMap((table) => partsOf(checked, table))
      .reduce((sum, entry) => sum + entry.uncompressedSize, 0)
    // Room for what writing the rows adds.
    const rowSpace = rowBytes * 2

    // A copy (a chat or a backup from another account) stores its files under the importer's own ids; look them up there.
    const isCopy = isChat ? !isSameAccount(manifest.user, currentUser) : isOtherAccount(manifest.user, currentUser)
    const ownerKey = importOwnerKey(currentUser)
    const records = await readFileIndex(checked)
    // Only a copy's own files move to ids of the importer's; a reference to a file it lacks keeps its id.
    const targetFor = (id: string) => (isCopy && records.has(id) ? ownedFileId(ownerKey, id) : id)
    const referenced = new Set<string>()
    const rows = await prepassRows(parts, checked, isChat, referenced)
    const chatFile = rows.chat
    if (isChat && !chatFile) {
      throw unsafe('A chat archive must hold exactly one chat and only its messages.')
    }
    const chat = chatFile && { ...chatFile, isCopy }
    const files = await planFileTargets(
      await sortFileReferences(referenced, records, targetFor, deps),
      records,
      targetFor,
      deps,
    )
    const bytes = files.fileTargets.reduce((sum, { record }) => sum + record.size, 0)
    await checkFreeSpace(bytes + rowSpace, deps.estimate)

    return {
      file,
      manifest,
      summary: buildExportSummary(
        {
          totalRows: rows.rows,
          exportedAt: manifest.exportedAt,
          user: manifest.user,
          chat,
          memoryContent: isChat ? null : rows.memoryContent,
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
        parts,
        totalRows: rows.rows,
        fileTargets: files.fileTargets,
        copy: isCopy ? { kind: isChat ? 'chat' : 'backup', ownerKey, archiveFileIds: new Set(records.keys()) } : null,
      },
    }
  } catch (error) {
    throw fromZipError(error)
  } finally {
    await zip.close()
  }
}

/** The entry's file, or null when it is over the size cap, can't be read or isn't the size its record says. */
const readRestorableFile = async (
  entry: ZipEntry,
  record: ArchiveFileRecord,
  limits: ArchiveLimits,
): Promise<Blob | null> => {
  if (entry.uncompressedSize > limits.fileBytes) {
    return null
  }
  try {
    const blob = await readEntryBlob(entry)
    return blob.size === record.size ? blob : null
  } catch (error) {
    if (error instanceof ZipStructureError) {
      return null
    }
    throw error
  }
}

/**
 * Writes the planned files, one at a time, never over one stored since the check. A file that can't be read from the
 * archive is counted as missing and the rest are still restored.
 */
const restoreFiles = async (
  plan: ArchivePlan,
  entries: Map<string, ZipEntry>,
  files: ArchiveImportResult['files'],
  options: ArchiveImportOptions,
  deps: ArchiveImportDeps,
): Promise<void> => {
  for (const [index, { record, target }] of plan.fileTargets.entries()) {
    if (await deps.hasAttachment(target)) {
      files.alreadyPresent += 1
    } else {
      const blob = await readRestorableFile(entries.get(fileEntryName(record.id)) as ZipEntry, record, deps.limits)
      if (blob) {
        await deps.putAttachment({
          id: target,
          filename: record.filename,
          mimeType: record.mimeType,
          size: record.size,
          createdAt: record.createdAt,
          blob,
        })
        files.restored += 1
      } else {
        files.missing += 1
      }
    }
    options.report({ phase: 'files', done: index + 1, total: plan.fileTargets.length })
  }
}

/**
 * The row mappers of a copy: a chat from another account, or a full backup from one, under ids of their own (derived
 * per row, so they stream like any other row). Otherwise none: a chat of the same account keeps its ids and file
 * references, like a full backup of the same account, so its messages still match the files other devices hold.
 */
const mappersFor = ({ copy }: ArchivePlan): RowMappers => {
  if (!copy) {
    return {}
  }
  const options = { renameFiles: copy.archiveFileIds }
  if (copy.kind === 'backup') {
    return createBackupRekey(copy.ownerKey, options)
  }
  const rekey = createChatRekey(copy.ownerKey, options)
  return { chat_threads: rekey.thread, chat_messages: rekey.message }
}

/**
 * Streams the rows, a full backup's or a single chat's, into batches of at most `rowBatchSize` rows and about
 * `batchBytes` of text (counted in UTF-16 code units), each written in its own transaction.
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
  const mappers = mappersFor(plan)
  const mapRow = (table: IncludedTableName, row: unknown) => {
    const mapper = mappers[table]
    return mapper && isRecord(row) ? mapper(row) : row
  }
  const progress = { done: 0 }
  const writeBatch = async (table: IncludedTableName, rows: unknown[]) => {
    const { upserted, skippedSecrets } = await db.transaction((tx) =>
      importRowBatch(tx, table, rows, { currentUserId: currentUser.id, isCopy: table in mappers }),
    )
    written.skippedSecrets += skippedSecrets
    if (upserted > 0) {
      written.tables[table] = { upserted: (written.tables[table]?.upserted ?? 0) + upserted }
    }
    progress.done += rows.length
    options.report({ phase: 'rows', done: progress.done, total: plan.totalRows })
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
 * transaction (a chat's thread first, then its messages), so a failure keeps what was written, and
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
  const zip = await openZip(preview.file).catch((error: unknown) => {
    throw fromZipError(error)
  })
  const files = { restored: 0, alreadyPresent: preview.files.alreadyPresent, missing: preview.files.missing }
  const written: Pick<ArchiveImportResult, 'tables' | 'skippedSecrets'> = { tables: {}, skippedSecrets: 0 }
  try {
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
    return { ...written, ignoredTableNames: preview.ignoredTableNames, files }
  } catch (error) {
    throw fromZipError(error)
  } finally {
    await zip.close()
  }
}
