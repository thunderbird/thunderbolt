/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveImportResult } from '@/dal/archive-import'
import { importUserData, type ImportingUser, type ImportResult } from '@/dal/import'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { deleteAttachment, putAttachment, type StoredFile } from '@/lib/file-blob-storage'
import type { TransferProgress } from '@/lib/transfer-job'
import { openZip, readEntryBlob, ZipStructureError, type ZipEntry } from '@/lib/zip'
import type { ConversationFilePlan, ConversationFileTarget } from './files'
import type { ConversationSelection } from './read-files'

/** A conversation import's result: the rows it wrote, and the files it stored before them. */
export type ConversationImportResult = ImportResult & { files: ArchiveImportResult['files'] }

/** The attachment store and clock the import writes with, so tests can replace them. */
export type ConversationFileDeps = {
  putAttachment: (file: StoredFile) => Promise<void>
  deleteAttachment: (id: string) => Promise<void>
  now: () => number
}

const defaultDeps: ConversationFileDeps = { putAttachment, deleteAttachment, now: () => Date.now() }

/** The entry's bytes, or null when it's gone, can't be read, or isn't the size the preview planned for. */
const readTarget = async (entry: ZipEntry | undefined, target: ConversationFileTarget): Promise<Blob | null> => {
  if (!entry || entry.uncompressedSize !== target.size) {
    return null
  }
  try {
    const blob = await readEntryBlob(entry)
    return blob.size === target.size ? new Blob([blob], { type: target.mimeType }) : null
  } catch (error) {
    if (error instanceof ZipStructureError) {
      return null
    }
    throw error
  }
}

/**
 * Copy the planned files from the export's ZIP into this device's attachment store, one at a time. A file that can't
 * be read is counted as missing and the rest are still stored. Returns the counts and the ids written.
 */
export const storeConversationFiles = async (
  plan: ConversationFilePlan,
  report: (progress: TransferProgress) => void,
  deps: ConversationFileDeps = defaultDeps,
) => {
  const zip = await openZip(plan.archive)
  try {
    const entries = new Map(zip.entries.map((entry) => [entry.filename, entry]))
    const written: string[] = []
    let missing = 0
    for (const [index, target] of plan.targets.entries()) {
      const blob = await readTarget(entries.get(target.entryName), target)
      if (blob) {
        const { id, filename, mimeType, size } = target
        await deps.putAttachment({ id, filename, mimeType, size, createdAt: deps.now(), blob })
        written.push(id)
      } else {
        missing += 1
      }
      report({ phase: 'files', done: index + 1, total: plan.targets.length })
    }
    return { files: { restored: written.length, alreadyPresent: 0, missing }, written }
  } finally {
    await zip.close()
  }
}

/**
 * Import a converted export: its files first, then its rows in one transaction. The files have fresh ids that nothing
 * else refers to, so when the rows fail they're removed again instead of being left behind with no way to reach them.
 */
export const importConversations = async (
  db: AnyDrizzleDatabase,
  selection: ConversationSelection,
  user: ImportingUser,
  report: (progress: TransferProgress) => void,
  deps: ConversationFileDeps = defaultDeps,
): Promise<ImportResult | ConversationImportResult> => {
  if (!selection.files) {
    return importUserData(db, selection.payload, user)
  }
  const { files, written } = await storeConversationFiles(selection.files, report, deps)
  try {
    return { ...(await importUserData(db, selection.payload, user)), files }
  } catch (error) {
    await Promise.all(written.map(deps.deleteAttachment))
    throw error
  }
}
