/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  archiveFileRecord,
  archiveManifest,
  classifyEntryName,
  fileEntryName,
  restorableFileName,
  restorableMimeType,
  rowPartName,
} from './archive-format'

const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe('classifyEntryName', () => {
  it('names every entry an export writes', () => {
    expect(classifyEntryName('manifest.json')).toEqual({ type: 'manifest' })
    expect(classifyEntryName('files.jsonl')).toEqual({ type: 'fileIndex' })
    expect(classifyEntryName(rowPartName('chat_messages', 12))).toEqual({
      type: 'rows',
      table: 'chat_messages',
      index: 12,
    })
    expect(classifyEntryName(fileEntryName(uuid))).toEqual({ type: 'file', id: uuid })
  })

  it('numbers parts with six digits', () => {
    expect(rowPartName('settings', 1)).toBe('rows/settings/000001.jsonl')
  })

  it('refuses every other name', () => {
    expect(classifyEntryName(`files/${uuid.toUpperCase()}`)).toBeNull()
    expect(classifyEntryName(`files/../${uuid}`)).toBeNull()
    expect(classifyEntryName('rows/../settings/000001.jsonl')).toBeNull()
    expect(classifyEntryName('rows/x/1.jsonl')).toBeNull()
    expect(classifyEntryName('rows/Settings/000001.jsonl')).toBeNull()
    expect(classifyEntryName('rows/settings/')).toBeNull()
    expect(classifyEntryName('files/')).toBeNull()
    expect(classifyEntryName('/manifest.json')).toBeNull()
    expect(classifyEntryName('manifest.json/')).toBeNull()
  })
})

describe('schemas', () => {
  it('accepts a manifest with or without a kind', () => {
    const manifest = { format: 'thunderbolt-export', schemaVersion: 2, exportedAt: 'x', user: { id: 'u', email: null } }
    expect(archiveManifest.safeParse(manifest).success).toBe(true)
    expect(archiveManifest.safeParse({ ...manifest, kind: 'chat' }).success).toBe(true)
    expect(archiveManifest.safeParse({ ...manifest, format: 'other' }).success).toBe(false)
    expect(archiveManifest.safeParse({ ...manifest, schemaVersion: 2.5 }).success).toBe(false)
  })

  it('accepts only whole, non-negative sizes and uuid ids in a file record', () => {
    const record = { id: uuid, filename: 'a.txt', mimeType: 'text/plain', size: 3, createdAt: 1 }
    expect(archiveFileRecord.safeParse(record).success).toBe(true)
    expect(archiveFileRecord.safeParse({ ...record, id: 'not-a-uuid' }).success).toBe(false)
    expect(archiveFileRecord.safeParse({ ...record, size: -1 }).success).toBe(false)
    expect(archiveFileRecord.safeParse({ ...record, size: 1.5 }).success).toBe(false)
    expect(archiveFileRecord.safeParse({ ...record, createdAt: Number.POSITIVE_INFINITY }).success).toBe(false)
  })
})

describe('restorableMimeType', () => {
  it('keeps the types the composer accepts', () => {
    expect(restorableMimeType('a.pdf', 'application/pdf')).toBe('application/pdf')
    expect(restorableMimeType('a.png', 'image/png')).toBe('image/png')
    expect(restorableMimeType('a.csv', 'text/csv')).toBe('text/csv')
  })

  it('resolves a missing type as the composer does', () => {
    expect(restorableMimeType('notes.md', '')).toBe('text/plain')
  })

  it('stores markup and other text types as plain text', () => {
    expect(restorableMimeType('page.html', 'text/html')).toBe('text/plain')
    expect(restorableMimeType('image.svg', 'text/xml')).toBe('text/plain')
  })

  it('stores anything else as opaque bytes', () => {
    expect(restorableMimeType('image.svg', 'image/svg+xml')).toBe('application/octet-stream')
    expect(restorableMimeType('a.exe', 'application/x-msdownload')).toBe('application/octet-stream')
  })
})

describe('restorableFileName', () => {
  it('makes the name safe and short', () => {
    expect(restorableFileName('a/b:c.txt')).toBe('a b c.txt')
    expect(restorableFileName('')).toBe('download')
    expect([...restorableFileName(`x.${'y'.repeat(400)}`)].length).toBe(255)
  })
})
