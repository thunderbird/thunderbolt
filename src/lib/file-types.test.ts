/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { baseName, binaryMimeType, fileExtension } from './file-types'

describe('baseName', () => {
  it('returns the last path segment', () => {
    expect(baseName('a/b/report.pdf')).toBe('report.pdf')
    expect(baseName('report.pdf')).toBe('report.pdf')
    expect(baseName('a/b/')).toBe('')
  })
})

describe('fileExtension', () => {
  it('lowercases the extension', () => {
    expect(fileExtension('Photo.JPG')).toBe('jpg')
    expect(fileExtension('archive.tar.gz')).toBe('gz')
  })

  it('returns an empty string without an extension', () => {
    expect(fileExtension('README')).toBe('')
    expect(fileExtension('.png')).toBe('')
  })
})

describe('binaryMimeType', () => {
  it('maps image and PDF extensions', () => {
    expect(binaryMimeType('dir/photo.PNG')).toBe('image/png')
    expect(binaryMimeType('scan.jpeg')).toBe('image/jpeg')
    expect(binaryMimeType('doc.pdf')).toBe('application/pdf')
  })

  it('returns null for other names', () => {
    expect(binaryMimeType('notes.md')).toBeNull()
    expect(binaryMimeType('dir.png/notes')).toBeNull()
  })
})
