/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { chatMessagesTable, chatThreadsTable } from '@/db/tables'
import { putAttachment } from '@/lib/file-blob-storage'
import { clearAttachmentStore } from '@/test-utils/archive-fixtures'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { ReactNode } from 'react'
import { ExportOptionsDialog } from './export-options-dialog'

const fileId = '00000000-0000-4000-8000-000000000001'
const fileBytes = 5_000_000

const settle = async (done: () => boolean) => {
  await act(async () => {
    const deadline = performance.now() + 3000
    while (!done() && performance.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve))
      await getClock().runAllAsync()
    }
  })
}

const renderDialog = (onExport = mock((_includeFiles: boolean) => {}), onCancel = mock(() => {})) => {
  const TestProvider = createTestProvider()
  const Wrapper = ({ children }: { children: ReactNode }) => <TestProvider>{children}</TestProvider>
  render(
    <ExportOptionsDialog
      open
      scope={{ kind: 'chat', threadId: 'thread-1' }}
      title="Export this chat"
      description="Choose what goes into the file."
      onExport={onExport}
      onCancel={onCancel}
    />,
    { wrapper: Wrapper },
  )
  return { onExport, onCancel }
}

const sizeText = () => screen.queryByText(/^Up to /)?.textContent ?? null

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

describe('ExportOptionsDialog', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
    await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title: 'Trip' })
    await getDb()
      .insert(chatMessagesTable)
      .values({
        id: 'm1',
        chatThreadId: 'thread-1',
        role: 'user',
        parts: [
          {
            type: 'data-attachment',
            data: { localFileId: fileId, filename: 'a.txt', mimeType: 'text/plain', size: 1 },
          },
        ] as typeof chatMessagesTable.$inferInsert.parts,
      })
    await putAttachment({
      id: fileId,
      filename: 'a.txt',
      mimeType: 'text/plain',
      size: fileBytes,
      createdAt: 1,
      blob: new Blob(['x']),
    })
  })

  afterEach(cleanup)

  it('starts with attachments included, shows a calculating state, then the total', async () => {
    renderDialog()

    const dialog = screen.getByRole('alertdialog', { name: 'Export this chat' })
    expect(within(dialog).getByRole('switch', { name: 'Include attachments' })).toBeChecked()
    expect(within(dialog).getByText('Calculating size…')).toBeInTheDocument()
    await settle(() => sizeText() !== null)

    expect(screen.queryByText('Calculating size…')).not.toBeInTheDocument()
    expect(sizeText()).toMatch(/^Up to 5/)
  })

  it('drops the attachments from the total when unchecked, and exports as the box says', async () => {
    const { onExport } = renderDialog()
    await settle(() => sizeText() !== null)
    const withFiles = sizeText()

    fireEvent.click(screen.getByRole('switch', { name: 'Include attachments' }))

    expect(sizeText()).not.toBe(withFiles)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(onExport).toHaveBeenCalledWith(false)
  })

  it('exports with attachments by default without waiting for the estimate', () => {
    const { onExport } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Export' }))

    expect(onExport).toHaveBeenCalledWith(true)
  })

  it('cancels', () => {
    const { onCancel } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onCancel).toHaveBeenCalled()
  })
})
