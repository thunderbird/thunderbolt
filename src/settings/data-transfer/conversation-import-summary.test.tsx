/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ConversationImportStats } from '@/lib/conversation-import'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import '@testing-library/jest-dom'
import { ConversationImportSummary } from './conversation-import-summary'

const stats = (overrides: Partial<ConversationImportStats> = {}): ConversationImportStats => ({
  inputConversations: 3,
  importedConversations: 3,
  importedMessages: 1_300,
  omittedMessages: 0,
  omittedContentParts: 0,
  unselectedNodes: 0,
  ...overrides,
})

const noFiles = { imported: 0, bytes: 0, omitted: 0 }

const count = (label: string) => screen.getByText(label, { selector: 'dt' }).parentElement

afterEach(cleanup)

describe('ConversationImportSummary', () => {
  it('shows what will be imported as counts, and no "Not imported" list when nothing was left out', () => {
    render(<ConversationImportSummary source="ChatGPT" stats={stats()} files={noFiles} />)
    expect(count('Chats')).toHaveTextContent('3')
    expect(count('Messages')).toHaveTextContent('1,300')
    expect(screen.queryByRole('heading', { name: 'Not imported' })).not.toBeInTheDocument()
    expect(screen.queryByText('Images and documents')).not.toBeInTheDocument()
  })

  it('counts the images and documents it brings, and lists the files and parts it skips', () => {
    render(
      <ConversationImportSummary
        source="ChatGPT"
        stats={stats({ omittedContentParts: 2 })}
        files={{ imported: 4, bytes: 2_048, omitted: 1 }}
      />,
    )
    expect(count('Images and documents')).toHaveTextContent(/4 \(.+\)/)
    expect(
      within(screen.getByRole('region', { name: 'Not imported' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      "1 image or file that isn't in the export or can't be stored",
      '2 voice recordings or other unsupported parts',
    ])
  })

  it('lists only the reasons that left something out, one line each', () => {
    render(
      <ConversationImportSummary
        source="ChatGPT"
        stats={stats({ inputConversations: 4, omittedMessages: 9, unselectedNodes: 1 })}
        files={noFiles}
      />,
    )
    const list = screen.getByRole('region', { name: 'Not imported' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      '9 tool, system or empty messages',
      '1 conversation with nothing to import',
      '1 message from an edited or regenerated version',
    ])
  })
})
