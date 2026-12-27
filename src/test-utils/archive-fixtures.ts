/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { archiveLimits, type ArchiveLimits } from '@/dal/archive-format'
import type { ArchiveImportDeps } from '@/dal/archive-import'
import { hasAttachment, putAttachment, storedAttachmentIds } from '@/lib/file-blob-storage'
import { attachmentDatabaseName } from '@/lib/local-data-owner'
import type { SaveSink } from '@/lib/save-sink'
import { createZipWriter } from '@/lib/zip'

/** A save sink that keeps the archive in memory, for tests. */
export const createMemorySink = () => {
  const chunks: Uint8Array[] = []
  const state = { finished: false, aborted: false }
  const sink: SaveSink = {
    isInMemory: true,
    writable: new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(new Uint8Array(chunk)) }),
    finish: async () => {
      await sink.writable.close()
      state.finished = true
      return 'test.zip'
    },
    abort: async () => {
      state.aborted = true
    },
  }
  return {
    sink,
    state,
    toFile: () =>
      new File(
        chunks.map((chunk) => new Uint8Array(chunk)),
        'test.zip',
      ),
  }
}

/** An entry for {@link buildTestArchive}: text is deflated, bytes are stored as they are. */
export type TestArchiveEntry = { name: string; text: string } | { name: string; bytes: Uint8Array }

/** Writes `entries` into a ZIP64 archive, for tests that need archives an export would never write. */
export const buildTestArchive = async (entries: TestArchiveEntry[]): Promise<File> => {
  const { sink, toFile } = createMemorySink()
  const zip = createZipWriter(sink.writable, new Date('2026-11-28T00:00:00Z'))
  for (const entry of entries) {
    await ('text' in entry
      ? zip.addText(entry.name, entry.text)
      : zip.addBlob(entry.name, new Blob([new Uint8Array(entry.bytes)])))
  }
  await zip.close()
  await sink.finish()
  return toFile()
}

/** The JSON Lines text of `rows`. */
export const jsonLines = (rows: unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('')

/** Empties this slot's attachment store, so tests that store files don't see each other's. */
export const clearAttachmentStore = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(attachmentDatabaseName())
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })

/** Import dependencies for tests: the real attachment store, no storage estimate, and the real limits unless given. */
export const testImportDeps = (
  overrides: Partial<Omit<ArchiveImportDeps, 'limits'>> & { limits?: Partial<ArchiveLimits> } = {},
): ArchiveImportDeps => ({
  hasAttachment,
  putAttachment,
  storedAttachmentIds,
  estimate: async () => undefined,
  ...overrides,
  limits: { ...archiveLimits, ...overrides.limits },
})
