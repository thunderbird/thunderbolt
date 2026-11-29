/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { chatExportFilenameFor, exportFilenameFor } from './export-download'

describe('exportFilenameFor', () => {
  it('formats the filename as YYYY-MM-DD.zip in local time', () => {
    // Using local-TZ constructor so the test is timezone-independent —
    // whatever the runner's TZ is, getFullYear/getMonth/getDate match.
    const date = new Date(2026, 5, 16, 12, 34, 56)
    expect(exportFilenameFor(date)).toBe('thunderbolt-export-2026-06-16.zip')
  })

  it('zero-pads month and day', () => {
    const date = new Date(2026, 0, 3, 0, 0, 0)
    expect(exportFilenameFor(date)).toBe('thunderbolt-export-2026-01-03.zip')
  })

  it('reflects the local calendar day even on the UTC boundary', () => {
    // 23:30 on the 16th locally is still the 16th in the filename, regardless
    // of whether that's a different UTC day for the runner.
    const date = new Date(2026, 5, 16, 23, 30, 0)
    expect(exportFilenameFor(date)).toBe('thunderbolt-export-2026-06-16.zip')
  })
})

describe('chatExportFilenameFor', () => {
  const date = new Date(2026, 5, 16, 12, 0, 0)

  it('names the file after the chat and the local day', () => {
    expect(chatExportFilenameFor('Trip plan', date)).toBe('thunderbolt-chat-Trip plan-2026-06-16.zip')
  })

  it('keeps dots and case inside the title', () => {
    expect(chatExportFilenameFor('Meeting with Dr. Smith', date)).toBe(
      'thunderbolt-chat-Meeting with Dr. Smith-2026-06-16.zip',
    )
    expect(chatExportFilenameFor('Plan v1.5 Notes', date)).toBe('thunderbolt-chat-Plan v1.5 Notes-2026-06-16.zip')
  })

  it('replaces characters a filesystem rejects', () => {
    expect(chatExportFilenameFor('a/b: c?', date)).toBe('thunderbolt-chat-a b c-2026-06-16.zip')
  })

  it('shortens a long title to 40 characters and keeps the date', () => {
    expect(chatExportFilenameFor('word '.repeat(100), date)).toBe(
      'thunderbolt-chat-word word word word word word word word-2026-06-16.zip',
    )
  })

  it('keeps the combining marks of scripts such as Devanagari', () => {
    expect(chatExportFilenameFor('हिन्दी में बातचीत', date)).toBe('thunderbolt-chat-हिन्दी में बातचीत-2026-06-16.zip')
  })

  it('falls back to "chat" for a title with nothing usable', () => {
    expect(chatExportFilenameFor(null, date)).toBe('thunderbolt-chat-chat-2026-06-16.zip')
    expect(chatExportFilenameFor('  ', date)).toBe('thunderbolt-chat-chat-2026-06-16.zip')
    expect(chatExportFilenameFor('???', date)).toBe('thunderbolt-chat-chat-2026-06-16.zip')
  })
})
