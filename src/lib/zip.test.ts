/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js'
import { describe, expect, it, spyOn } from 'bun:test'
import {
  createZipWriter,
  forEachEntryLine,
  forEachLine,
  openZip,
  readEntryBlob,
  readEntryBytes,
  ZipStructureError,
  type ZipEntry,
} from './zip'

/** Builds an archive in memory from text (deflated) and byte (stored) entries. */
const buildZip = async (entries: Array<[string, string | Uint8Array]>): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = []
  const writable = new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(chunk) })
  const writer = createZipWriter(writable, new Date('2026-01-02T03:04:05Z'))
  for (const [name, content] of entries) {
    await (typeof content === 'string'
      ? writer.addText(name, content)
      : writer.addBlob(name, new Blob([new Uint8Array(content)])))
  }
  await writer.close()
  await writable.close()
  return new Uint8Array(await new Blob(chunks.map((chunk) => new Uint8Array(chunk))).arrayBuffer())
}

const entryNamed = (entries: ZipEntry[], name: string): ZipEntry => {
  const entry = entries.find(({ filename }) => filename === name)
  if (!entry) {
    throw new Error(`No ${name}`)
  }
  return entry
}

const linesOf = async (bytes: Uint8Array, name: string): Promise<string[]> => {
  const { entries, close } = await openZip(new Blob([new Uint8Array(bytes)]))
  const lines: string[] = []
  try {
    await forEachEntryLine(entryNamed(entries, name), (line) => void lines.push(line))
  } finally {
    await close()
  }
  return lines
}

/** Overwrites the compression method of every local and central header. */
const patchCompressionMethod = (bytes: Uint8Array, method: number): Uint8Array => {
  const patched = new Uint8Array(bytes)
  const view = new DataView(patched.buffer)
  for (let offset = 0; offset < patched.length - 4; offset += 1) {
    const signature = view.getUint32(offset, true)
    if (signature === 0x04034b50) {
      view.setUint16(offset + 8, method, true)
    } else if (signature === 0x02014b50) {
      view.setUint16(offset + 10, method, true)
    }
  }
  return patched
}

describe('zip', () => {
  it('round-trips a deflated text entry and a stored blob as ZIP64', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252])
    const archive = await buildZip([
      ['a.txt', 'hello\nworld'],
      ['b.bin', bytes],
    ])
    const { entries, close } = await openZip(new Blob([new Uint8Array(archive)]))
    expect(entries.map(({ filename }) => filename)).toEqual(['a.txt', 'b.bin'])
    expect(entryNamed(entries, 'a.txt').compressionMethod).toBe(8)
    expect(entryNamed(entries, 'b.bin').compressionMethod).toBe(0)
    expect(entryNamed(entries, 'b.bin').zip64).toBe(true)
    expect(entryNamed(entries, 'a.txt').lastModDate.getUTCFullYear()).toBe(2026)
    expect(await readEntryBytes(entryNamed(entries, 'b.bin'))).toEqual(bytes)
    expect(new TextDecoder().decode(await readEntryBytes(entryNamed(entries, 'a.txt')))).toBe('hello\nworld')
    await close()
  })

  it('never starts a worker', async () => {
    const workerSpy = spyOn(globalThis, 'Worker')
    try {
      const archive = await buildZip([['a.txt', 'one\ntwo']])
      expect(await linesOf(archive, 'a.txt')).toEqual(['one', 'two'])
      expect(workerSpy).not.toHaveBeenCalled()
    } finally {
      workerSpy.mockRestore()
    }
  })

  it('splits lines on LF, drops CR and empty lines, and keeps a last line without a newline', async () => {
    const archive = await buildZip([['rows.jsonl', 'one\r\n\ntwo\n\r\nthree']])
    expect(await linesOf(archive, 'rows.jsonl')).toEqual(['one', 'two', 'three'])
  })

  it('joins lines split across chunks, multi-byte characters included', async () => {
    const long = `${'é'.repeat(50_000)}字`
    const archive = await buildZip([['rows.jsonl', `${long}\n${long}\n`]])
    expect(await linesOf(archive, 'rows.jsonl')).toEqual([long, long])
  })

  it('keeps a line of any length, with or without a newline after it', async () => {
    const long = 'x'.repeat(3 * 1024 * 1024)
    expect(await linesOf(await buildZip([['rows.jsonl', `ok\n${long}\n`]]), 'rows.jsonl')).toEqual(['ok', long])
    expect(await linesOf(await buildZip([['rows.jsonl', long]]), 'rows.jsonl')).toEqual([long])
  })

  it('joins a long line split across many chunks, with newlines anywhere in a chunk', async () => {
    const long = 'abcdefghij'.repeat(100_000)
    const text = `first\n${long}\r\n\nmiddle\n${long}`
    // 7-character chunks, so every newline lands at a different place in its chunk.
    const chunks = Array.from({ length: Math.ceil(text.length / 7) }, (_, n) => text.slice(n * 7, n * 7 + 7))
    const lines: string[] = []
    await forEachLine(
      async () => chunks.shift() ?? null,
      (line) => void lines.push(line),
    )
    expect(lines).toEqual(['first', long, 'middle', long])
  })

  /** Feeds `chunks` to {@link forEachLine} and collects the lines. */
  const splitChunks = async (chunks: string[]) => {
    const queue = [...chunks]
    const lines: string[] = []
    await forEachLine(
      async () => queue.shift() ?? null,
      (line) => void lines.push(line),
    )
    return lines
  }

  it('drops a CR whose LF arrives in the next chunk', async () => {
    expect(await splitChunks(['a\r', '\nb\r', '\n'])).toEqual(['a', 'b'])
  })

  it('calls an entry that ends inside a UTF-8 character malformed', async () => {
    const cut = new Uint8Array([...new TextEncoder().encode('{"a":1}\n'), 0xc3])
    const error = await linesOf(await buildZip([['rows.jsonl', cut]]), 'rows.jsonl').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ZipStructureError)
    expect((error as ZipStructureError).reason).toBe('malformed')
  })

  it('reads a stored entry into a Blob', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252])
    const { entries, close } = await openZip(new Blob([new Uint8Array(await buildZip([['files/a', bytes]]))]))
    const blob = await readEntryBlob(entryNamed(entries, 'files/a'))
    await close()
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  })

  it('passes errors from the line callback through unchanged', async () => {
    const archive = await buildZip([['rows.jsonl', 'one\ntwo']])
    const { entries, close } = await openZip(new Blob([new Uint8Array(archive)]))
    const failure = new Error('bad row')
    await expect(
      forEachEntryLine(entryNamed(entries, 'rows.jsonl'), () => {
        throw failure
      }),
    ).rejects.toBe(failure)
    await close()
  })

  it('settles when zip.js refuses an entry before writing', async () => {
    const archive = patchCompressionMethod(await buildZip([['rows.jsonl', 'one\ntwo']]), 99)
    const error = await linesOf(archive, 'rows.jsonl').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ZipStructureError)
    expect((error as ZipStructureError).reason).toBe('malformed')
  })

  it('calls a truncated archive incomplete', async () => {
    const archive = await buildZip([['a.txt', 'hello']])
    const error = await openZip(new Blob([archive.slice(0, archive.length - 30)])).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ZipStructureError)
    expect((error as ZipStructureError).reason).toBe('incomplete')
  })

  it('refuses to read an entry whose bytes overlap another', async () => {
    // A plain (not ZIP64) archive keeps each entry's offset in its central record, where it can be pointed elsewhere.
    const blobWriter = new BlobWriter()
    const writer = new ZipWriter(blobWriter, { useWebWorkers: false, level: 0 })
    await writer.add('a.txt', new TextReader('first entry'))
    await writer.add('b.txt', new TextReader('second entry'))
    await writer.close()
    const bytes = new Uint8Array(await (await blobWriter.getData()).arrayBuffer())
    const view = new DataView(bytes.buffer)
    const central = [...bytes.keys()].filter(
      (offset) => offset + 4 <= bytes.length && view.getUint32(offset, true) === 0x02014b50,
    )
    view.setUint32(central[1] + 42, view.getUint32(central[0] + 42, true), true)

    const { entries, close } = await openZip(new Blob([bytes]))
    await readEntryBytes(entryNamed(entries, 'a.txt'))
    const error = await readEntryBytes(entryNamed(entries, 'b.txt')).catch((caught: unknown) => caught)
    await close()
    expect(error).toBeInstanceOf(ZipStructureError)
    expect((error as ZipStructureError).reason).toBe('malformed')
  })
})
