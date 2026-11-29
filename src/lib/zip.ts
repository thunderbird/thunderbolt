/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The only module that imports zip.js. It loads the `zip-core-native` entry, which has no inline worker and no
 * WebAssembly, and turns workers off everywhere, because the Tauri CSP has no `blob:`. Where the webview has no
 * native `CompressionStream('deflate-raw')`, zip.js falls back to its bundled JS zlib.
 */

import {
  BlobReader,
  BlobWriter,
  configure,
  ERR_CENTRAL_DIRECTORY_NOT_FOUND,
  ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND,
  ERR_EOCDR_NOT_FOUND,
  TextReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
  type Entry,
  type FileEntry,
} from '@zip.js/zip.js/lib/zip-core-native.js'

configure({ useWebWorkers: false })

export type ZipEntry = Entry

/** An archive zip.js could not read: cut short (`incomplete`), or broken or crafted (`malformed`). */
export class ZipStructureError extends Error {
  readonly reason: 'incomplete' | 'malformed'

  constructor(reason: 'incomplete' | 'malformed', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZipStructureError'
    this.reason = reason
  }
}

const incompleteErrors: ReadonlySet<string> = new Set([
  ERR_EOCDR_NOT_FOUND,
  ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND,
  ERR_CENTRAL_DIRECTORY_NOT_FOUND,
])

const toStructureError = (error: unknown): ZipStructureError => {
  if (error instanceof ZipStructureError) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new ZipStructureError(incompleteErrors.has(message) ? 'incomplete' : 'malformed', message, { cause: error })
}

// `checkOverlappingEntry` refuses an entry whose bytes overlap one already read, so a few MB can't be read again and
// again under many entries' names.
const readOptions = { useWebWorkers: false, strictness: 'strict', checkOverlappingEntry: true } as const

/**
 * Throws when entries' compressed bytes overlap, or run past the central directory: an archive made of repeated
 * references to the same bytes could otherwise declare far more data than the file holds.
 */
const checkEntriesDisjoint = (entries: ZipEntry[], end: number): void => {
  const sorted = [...entries].sort((a, b) => a.offset - b.offset)
  sorted.forEach((entry, index) => {
    const next = index + 1 < sorted.length ? sorted[index + 1].offset : end
    if (entry.offset + entry.compressedSize > next) {
      throw new ZipStructureError('malformed', `${entry.filename} overlaps another entry.`)
    }
  })
}

export type ZipArchiveWriter = {
  /** Adds a deflated text entry. */
  addText: (name: string, text: string) => Promise<void>
  /** Adds an entry stored as it is, without compression. */
  addBlob: (name: string, blob: Blob) => Promise<void>
  /** Writes the central directory. The writable stays open for its owner to close. */
  close: () => Promise<void>
}

/**
 * A ZIP64 writer into `writable`, stamping every entry with `lastModDate`. To cancel, make the writable's next write
 * fail: zip.js holds its lock, so it can't be aborted from outside.
 */
export const createZipWriter = (writable: WritableStream<Uint8Array>, lastModDate: Date): ZipArchiveWriter => {
  const writer = new ZipWriter(writable, { zip64: true, useWebWorkers: false, preventClose: true, lastModDate })
  return {
    addText: async (name, text) => {
      await writer.add(name, new TextReader(text), { level: 6, lastModDate, useWebWorkers: false })
    },
    addBlob: async (name, blob) => {
      await writer.add(name, new BlobReader(blob), { level: 0, lastModDate, useWebWorkers: false })
    },
    close: async () => {
      await writer.close()
    },
  }
}

/**
 * Opens with strictness 'strict'. EOCD or central-directory errors become ZipStructureError('incomplete'); every other
 * zip.js error becomes 'malformed'. It throws 'malformed' once more than `maxEntries` entries arrive, so a crafted
 * archive can't make it allocate without limit, and when entries overlap.
 */
export const openZip = async (
  file: Blob,
  maxEntries: number,
): Promise<{ entries: ZipEntry[]; close: () => Promise<void> }> => {
  const reader = new ZipReader(new BlobReader(file), readOptions)
  const entries: ZipEntry[] = []
  try {
    for await (const entry of reader.getEntriesGenerator(readOptions)) {
      if (entries.length >= maxEntries) {
        throw new ZipStructureError('malformed', `The archive holds more than ${maxEntries} entries.`)
      }
      entries.push(entry)
    }
    checkEntriesDisjoint(entries, reader.directoryOffset ?? file.size)
  } catch (error) {
    await reader.close()
    throw toStructureError(error)
  }
  return { entries, close: () => reader.close() }
}

const fileEntry = (entry: ZipEntry): FileEntry => {
  if (entry.directory) {
    throw new ZipStructureError('malformed', `${entry.filename} is a directory.`)
  }
  return entry
}

/** Reads a small entry into memory through zip.js's own Uint8ArrayWriter. The caller checks its size cap first. */
export const readEntryBytes = async (entry: ZipEntry): Promise<Uint8Array<ArrayBuffer>> => {
  try {
    return await fileEntry(entry).getData(new Uint8ArrayWriter(), readOptions)
  } catch (error) {
    throw toStructureError(error)
  }
}

/** Streams an entry into a Blob, without a size cap. */
export const readEntryBlob = async (entry: ZipEntry): Promise<Blob> => {
  try {
    return await fileEntry(entry).getData(new BlobWriter(), readOptions)
  } catch (error) {
    throw toStructureError(error)
  }
}

/** Characters a line gathers before its chunks are first joined into one string; the mark doubles each time. */
const firstCollapseLength = 16 * 1024 * 1024

/**
 * Splits text, read chunk by chunk from `nextText` until it returns null, into lines, calling `onLine` for each. Splits
 * on \n, strips a trailing \r, keeps a last line with no newline, and skips empty lines. Only each new chunk is
 * searched, and a line's chunks are joined at its newline, and also whenever the line reaches a mark that doubles each
 * time, so a long line costs time in proportion to its length and is held as one string. A line too long for a JS
 * string therefore fails as soon as it passes the engine's limit, as `malformed`, rather than gathering chunks until
 * memory runs out. Errors from `nextText` and `onLine` pass through untouched.
 */
export const forEachLine = async (
  nextText: () => Promise<string | null>,
  onLine: (line: string) => Promise<void> | void,
  sourceName: string,
  { collapseAt = firstCollapseLength }: { collapseAt?: number } = {},
): Promise<void> => {
  const line = { parts: [] as string[], length: 0, collapseAt }
  const joinParts = (): string => {
    try {
      return line.parts.join('')
    } catch (error) {
      if (error instanceof RangeError) {
        throw new ZipStructureError('malformed', `A line in ${sourceName} is too long to read.`, { cause: error })
      }
      throw error
    }
  }
  const append = (text: string) => {
    line.parts.push(text)
    line.length += text.length
    if (line.length >= line.collapseAt) {
      line.parts = [joinParts()]
      line.collapseAt *= 2
    }
  }
  const emit = async () => {
    const raw = joinParts()
    Object.assign(line, { parts: [], length: 0, collapseAt })
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (text) {
      await onLine(text)
    }
  }
  for (let text = await nextText(); text !== null; text = await nextText()) {
    let start = 0
    for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', start)) {
      append(text.slice(start, newline))
      await emit()
      start = newline + 1
    }
    if (start < text.length) {
      append(text.slice(start))
    }
  }
  await emit()
}

/**
 * Streams an entry as UTF-8 lines (see {@link forEachLine}). Throws ZipStructureError('malformed') on bytes that
 * aren't UTF-8. Only one line is held at a time, and no line length is capped: a line is one row, which the exporter
 * held as a string, so a cap could only refuse a backup the app wrote itself.
 */
export const forEachEntryLine = async (
  entry: ZipEntry,
  onLine: (line: string) => Promise<void> | void,
): Promise<void> => {
  const source = fileEntry(entry)
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const inflated = source.getData(writable, readOptions).catch(async (error: unknown) => {
    // zip.js leaves our writable open when it refuses an entry before writing, so the reader below would wait forever.
    if (!writable.locked) {
      await writable.abort(error).catch(() => {})
    }
    throw error
  })
  // Handled below once the lines are read; this keeps a rejection that lands while `onLine` awaits from being unhandled.
  inflated.catch(() => {})
  const reader = readable.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const state = { ended: false }
  /** The next decoded text, then the decoder's last text, then null. zip.js and decoder errors become structure
   * errors here, while errors thrown by `onLine` pass through untouched. */
  const nextText = async (): Promise<string | null> => {
    if (state.ended) {
      return null
    }
    try {
      const { done, value } = await reader.read()
      if (done) {
        state.ended = true
        return decoder.decode()
      }
      return decoder.decode(value, { stream: true })
    } catch (error) {
      throw toStructureError(error)
    }
  }
  try {
    await forEachLine(nextText, onLine, entry.filename)
    await inflated.catch((error: unknown) => {
      throw toStructureError(error)
    })
  } finally {
    await Promise.allSettled([reader.cancel(), inflated])
  }
}
