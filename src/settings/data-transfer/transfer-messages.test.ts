/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ArchiveImportError } from '@/dal/archive-format'
import { ImportFormatError } from '@/dal/import'
import { ConversationImportError } from '@/lib/conversation-import/errors'
import { getFormatters } from '@/i18n/format'
import { describe, expect, it, spyOn } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describeImportError, NotAnExportError } from './transfer-messages'

const describeError = (error: unknown) => describeImportError(error, 'Thunderbolt', getFormatters('en'))

describe('describeImportError', () => {
  it('maps each archive refusal to its own words', () => {
    expect(describeError(new ArchiveImportError('incomplete', 'x'))).toBe(
      'This file is incomplete. It may not have finished saving or downloading.',
    )
    expect(describeError(new ArchiveImportError('not_an_export', 'x'))).toBe(
      'Select a Thunderbolt backup or a ChatGPT ZIP or conversations JSON export.',
    )
    expect(describeError(new NotAnExportError())).toBe(
      'Select a Thunderbolt backup or a ChatGPT ZIP or conversations JSON export.',
    )
    expect(describeError(new ArchiveImportError('newer_version', 'x'))).toContain('newer version of Thunderbolt')
    expect(describeError(new ArchiveImportError('unsafe', 'x'))).toContain('an export never contains')
    expect(describeError(new ArchiveImportError('no_space', 'x', { bytesShort: 2_000_000 }))).toContain(
      getFormatters('en').fileSize(2_000_000),
    )
  })

  it('translates a conversation import refusal from its code, not its English message', () => {
    expect(describeError(new ConversationImportError({ code: 'no_messages' }, 'x'))).toBe(
      'No readable user or assistant messages were found in this export.',
    )
    expect(describeError(new ConversationImportError({ code: 'archive_no_conversations' }, 'x'))).toContain(
      'or a Thunderbolt backup.',
    )
    expect(
      describeError(
        new ConversationImportError({ code: 'archive_unparseable_entry', filename: 'conversations.json' }, 'x'),
      ),
    ).toBe('Could not parse "conversations.json" in the ZIP as JSON.')
    expect(describeError(new ConversationImportError({ code: 'missing_mapping', conversation: 3 }, 'x'))).toBe(
      'Conversation 3 is missing its message mapping.',
    )
  })

  it('keeps the detail of a format or parse error', () => {
    expect(describeError(new ImportFormatError('Row in "tasks" is not an object.'))).toBe(
      'Row in "tasks" is not an object.',
    )
    expect(describeError(new SyntaxError('Could not parse "a.json" as JSON'))).toBe('Could not parse "a.json" as JSON')
  })

  it('never shows or logs the values of a failed write, which may be saved keys', () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const error = new DrizzleQueryError('insert into "models_secrets"', ['sk-secret'], new Error('constraint failed'))
      expect(describeError(error)).toBe('Failed to import data.')
      expect(logged.mock.calls[0][1]).not.toHaveProperty('params')
      expect(JSON.stringify(logged.mock.calls[0][1])).not.toContain('sk-secret')
      expect(describeError(new Error('anything else'))).toBe('Failed to import data.')
    } finally {
      logged.mockRestore()
    }
  })
})
