/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { readFile } from 'node:fs/promises'
import {
  BlobReader,
  BlobWriter,
  TextReader,
  TextWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from '@zip.js/zip.js/lib/zip-core-native.js'

export type ArchiveManifest = {
  kind?: string
  attachments?: string
  user: { id: string; email: string | null }
  schemaVersion: number
}

export type ArchiveFile = { record: Record<string, unknown>; bytes: Buffer }

export type ReadArchive = {
  manifest: ArchiveManifest
  /** Rows per table, from every part. A table with no rows has no parts, and so no key. */
  tables: Record<string, Array<Record<string, unknown>>>
  files: Map<string, ArchiveFile>
  /** Every JSON Lines entry joined, for `toContain` checks on the whole file. */
  raw: string
}

const linesOf = (text: string): Array<Record<string, unknown>> =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

/** Reads a backup archive the app saved. */
export const readExportArchive = async (path: string): Promise<ReadArchive> => {
  const reader = new ZipReader(new BlobReader(new Blob([await readFile(path)])), { useWebWorkers: false })
  const entries = await reader.getEntries()
  const texts = new Map<string, string>()
  const bytes = new Map<string, Buffer>()
  for (const entry of entries) {
    if (entry.directory) {
      continue
    }
    if (entry.filename.startsWith('files/')) {
      bytes.set(entry.filename.slice('files/'.length), Buffer.from(await entry.getData(new Uint8ArrayWriter())))
    } else {
      texts.set(entry.filename, await entry.getData(new TextWriter()))
    }
  }
  await reader.close()

  const tables: ReadArchive['tables'] = {}
  for (const [name, text] of texts) {
    const table = /^rows\/([^/]+)\//.exec(name)?.[1]
    if (table) {
      tables[table] = [...(tables[table] ?? []), ...linesOf(text)]
    }
  }
  const files = new Map(
    linesOf(texts.get('files.jsonl') ?? '').map((record) => [
      String(record.id),
      { record, bytes: bytes.get(String(record.id)) ?? Buffer.alloc(0) },
    ]),
  )
  const raw = [...texts]
    .filter(([name]) => name.endsWith('.jsonl'))
    .map(([, text]) => text)
    .join('')
  return { manifest: JSON.parse(texts.get('manifest.json') ?? '{}') as ArchiveManifest, tables, files, raw }
}

export type ArchiveSpec = {
  manifest?: Record<string, unknown>
  tables: Record<string, unknown[]>
  files?: Array<{ id: string; filename: string; mimeType: string; text: string }>
  /** Leave these files out of the archive while keeping the rows that refer to them. */
  dropFiles?: string[]
  /** Cut this many bytes off the end, as a download that didn't finish. */
  truncateBy?: number
}

/** Builds a backup archive in the app's format (schema version 2), optionally damaged. */
export const buildArchive = async (spec: ArchiveSpec): Promise<Buffer> => {
  const lastModDate = new Date()
  const blobWriter = new BlobWriter('application/zip')
  const writer = new ZipWriter(blobWriter, { zip64: true, useWebWorkers: false, lastModDate })
  const manifest = {
    format: 'thunderbolt-export',
    schemaVersion: 2,
    exportedAt: lastModDate.toISOString(),
    user: { id: 'fixture', email: null },
    ...spec.manifest,
  }
  await writer.add('manifest.json', new TextReader(JSON.stringify(manifest)))
  for (const [table, rows] of Object.entries(spec.tables)) {
    const text = rows.map((row) => `${JSON.stringify(row)}\n`).join('')
    await writer.add(`rows/${table}/000001.jsonl`, new TextReader(text))
  }
  const files = (spec.files ?? []).filter(({ id }) => !spec.dropFiles?.includes(id))
  for (const file of files) {
    await writer.add(`files/${file.id}`, new Uint8ArrayReader(new TextEncoder().encode(file.text)), { level: 0 })
  }
  const index = files.map(({ id, filename, mimeType, text }) => ({
    id,
    filename,
    mimeType,
    size: new TextEncoder().encode(text).byteLength,
    createdAt: lastModDate.getTime(),
  }))
  await writer.add('files.jsonl', new TextReader(index.map((record) => `${JSON.stringify(record)}\n`).join('')))
  await writer.close()
  const buffer = Buffer.from(await (await blobWriter.getData()).arrayBuffer())
  return spec.truncateBy ? buffer.subarray(0, buffer.length - spec.truncateBy) : buffer
}
