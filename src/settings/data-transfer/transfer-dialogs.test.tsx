/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveImportResult, ArchivePreview } from '@/dal/archive-import'
import type { ExportSummary } from '@/dal/import'
import type { ImportPreview, TransferJob } from '@/lib/transfer-job'
import '@testing-library/jest-dom'
import { getClock } from '@/testing-library'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ExportDialog } from './export-dialog'
import { ImportDialog } from './import-dialog'

const summary = (chat: ExportSummary['chat'] = null): ExportSummary => ({
  totalRows: 3,
  exportedAtLabel: null,
  sourceEmail: null,
  accountMismatch: false,
  chat,
  memoryContent: null,
  sensitive: null,
})

const backupPreview: ImportPreview = { source: 'json', payload: {}, summary: summary() }

const archivePreview = (
  attachments: unknown,
  chat: ExportSummary['chat'] = null,
  files: ArchivePreview['files'] = { toRestore: 0, bytes: 0, alreadyPresent: 0, missing: 2 },
): ImportPreview => ({
  source: 'archive',
  archive: {
    file: new File([], 'backup.zip'),
    manifest: { format: 'thunderbolt-export', schemaVersion: 2, exportedAt: '', user: null, attachments },
    summary: summary(chat),
    files,
    ignoredTableNames: [],
    plan: { parts: [], totalRows: 0, fileTargets: [], copy: null },
  },
})

const conversationPreview: ImportPreview = {
  source: 'conversations',
  payload: {
    format: 'thunderbolt-export',
    schemaVersion: 1,
    exportedAt: '',
    user: { id: 'chatgpt-import', email: null },
    tables: { chat_threads: [], chat_messages: [] },
  },
  summary: summary(),
  conversations: {
    source: 'ChatGPT',
    stats: {
      inputConversations: 1,
      importedConversations: 1,
      importedMessages: 2,
      omittedMessages: 0,
      omittedContentParts: 0,
      unselectedNodes: 0,
    },
    files: { imported: 2, bytes: 2_048, omitted: 1 },
  },
  files: { archive: new File([], 'chatgpt.zip'), targets: [], bytes: 2_048 },
}

const running = (overrides: Partial<Extract<TransferJob, { status: 'running' }>>): TransferJob => ({
  status: 'running',
  kind: 'import',
  progress: { phase: 'rows', done: 1, total: 4 },
  canStop: true,
  ...overrides,
})

const imported = (
  files: ArchiveImportResult['files'],
  preview: ImportPreview = backupPreview,
  skippedSecrets = 0,
): TransferJob => ({
  status: 'finished',
  outcome: {
    kind: 'import',
    preview,
    result: {
      tables: { chat_threads: { upserted: 2 }, chat_messages: { upserted: 1_200 }, settings: { upserted: 5 } },
      ignoredTableNames: [],
      files,
      skippedSecrets,
    },
  },
})

const exported = (missingFiles = 0): TransferJob => ({
  status: 'finished',
  outcome: {
    kind: 'export',
    result: {
      name: 'thunderbolt-export-2026-12-01.zip',
      files: 3,
      missingFiles,
    },
  },
})

const handlers = () => ({
  onStop: mock(),
  onClose: mock(),
  onDismiss: mock(),
  onConfirm: mock(),
  returnFocusTo: () => null,
})

const renderImport = (job: TransferJob, isClosed = false) => {
  const { onStop: _onStop, ...props } = handlers()
  render(<ImportDialog job={job} isClosed={isClosed} {...props} />)
  return props
}

const renderExport = (job: TransferJob, isClosed = false) => {
  const props = handlers()
  render(<ExportDialog job={job} isClosed={isClosed} {...props} />)
  return props
}

/** The `<dt>`/`<dd>` pairs of the result's counts list, as label → value. */
const counts = () =>
  Object.fromEntries(
    [...document.querySelectorAll('dl > div')].map((row) => [
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ]),
  )

afterEach(cleanup)

describe('ImportDialog', () => {
  it('asks first, and confirms through Import', () => {
    const props = renderImport({ status: 'confirming', preview: backupPreview })
    expect(screen.getByRole('alertdialog', { name: 'Import this backup?' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(props.onConfirm).toHaveBeenCalled()
  })

  it('shows a confirmed import running, with no Stop since it runs to the end', () => {
    renderImport(running({ preview: backupPreview, canStop: false }))
    expect(screen.getByRole('alertdialog', { name: 'Importing your backup' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Restoring chats and settings… 1 of 4' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('moves focus into the dialog on every step that has no Cancel', () => {
    renderImport(running({ preview: backupPreview }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
    cleanup()
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Done' }))
  })

  it('closes a running import with its button or Esc, leaving the job alone', () => {
    const props = renderImport(running({ preview: backupPreview }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(props.onClose).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(props.onClose).toHaveBeenCalledTimes(2)
    expect(props.onDismiss).not.toHaveBeenCalled()
  })

  it('stays closed while a file is checked, or after its dialog was closed', () => {
    renderImport(running({ progress: { phase: 'preparing', done: 0, total: 0 } }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    cleanup()
    renderImport(running({ preview: backupPreview }), true)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('ends with the counts, and Done clears the result', () => {
    const props = renderImport(imported({ restored: 4, alreadyPresent: 1, missing: 0 }))
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')
    expect(counts()).toEqual({ Chats: '2', Messages: '1,200', 'Files restored': '4' })
    expect(screen.queryByText(/wasn't in the backup|weren't in the backup/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(props.onDismiss).toHaveBeenCalled()
  })

  it('says what a conversation import stored, in the words of an export', () => {
    renderImport(imported({ restored: 2, alreadyPresent: 0, missing: 1 }, conversationPreview))
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Conversations imported')
    expect(counts()).toMatchObject({ 'Files imported': '2' })
    expect(screen.getByText("1 file couldn't be read from the export, so it wasn't imported.")).toBeInTheDocument()
    expect(screen.queryByText(/backup/)).not.toBeInTheDocument()
  })

  it('previews the images and documents a conversation import brings, and the ones it skips', () => {
    renderImport({ status: 'confirming', preview: conversationPreview })
    const dialog = screen.getByRole('alertdialog', { name: 'Import 1 conversation from ChatGPT?' })
    expect(within(dialog).getByText('Images and documents', { selector: 'dt' }).parentElement).toHaveTextContent(
      /2 \(.+\)/,
    )
    expect(within(dialog).getByRole('region', { name: 'Not imported' })).toHaveTextContent(
      "1 image or file that isn't in the export or can't be stored",
    )
  })

  it('names files the backup lacked, in one sentence', () => {
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 3 }))
    expect(screen.getByText("3 files weren't in the backup, so they won't open.")).toBeInTheDocument()
  })

  it('says a backup was made without attachments instead of naming missing files', () => {
    renderImport(imported({ restored: 0, alreadyPresent: 0, missing: 2 }, archivePreview('excluded')))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent('This backup was made without attachments.')
    expect(dialog).not.toHaveTextContent(/weren't in the backup/)
  })

  it('says a chat was exported without attachments', () => {
    const chat = { id: 'c1', title: 'Trip', messageCount: 2, isCopy: false }
    renderImport(imported({ restored: 0, alreadyPresent: 0, missing: 1 }, archivePreview('excluded', chat)))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('This chat was exported without attachments.')
  })

  it('still names files missing from a backup that included attachments', () => {
    renderImport(imported({ restored: 0, alreadyPresent: 0, missing: 2 }, archivePreview(undefined)))
    expect(screen.getByRole('alertdialog')).toHaveTextContent("2 files weren't in the backup, so they won't open.")
  })

  it('says how many saved keys it left out, only when it left some out', () => {
    renderImport(imported({ restored: 0, alreadyPresent: 0, missing: 1 }, backupPreview, 2))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent(
      "1 file wasn't in the backup, so it won't open. 2 saved keys didn't match their connections and weren't imported.",
    )
    cleanup()
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/saved key/)
  })

  it('says why a failed import failed, without counts', () => {
    renderImport({ status: 'failed', kind: 'import', message: 'Failed to import data.', preview: backupPreview })
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Import failed')
    expect(screen.getByText('Failed to import data.')).toBeInTheDocument()
    expect(document.querySelector('dl')).toBeNull()
  })

  it('names a chat in its headline and leaves out the chat count', () => {
    const chat = { title: 'Trip plan', messageCount: 2, isCopy: true }
    renderImport(
      imported(
        { restored: 0, alreadyPresent: 0, missing: 0 },
        {
          source: 'json',
          payload: {},
          summary: summary(chat),
        },
      ),
    )
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported a copy of the chat “Trip plan”.')
    expect(counts()).not.toHaveProperty('Chats')
  })
})

describe('the confirm step', () => {
  it('names the first five origins and counts the other servers', () => {
    const origins = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `https://${name}.example.com`)
    const preview: ImportPreview = {
      source: 'json',
      payload: {},
      summary: {
        ...summary(),
        sensitive: {
          mcpServers: { count: 7, origins },
          providerConnections: 0,
          modelsWithOwnUrl: { count: 1, origins: ['https://llm.example.com'] },
          agents: 0,
          secrets: 0,
        },
      },
    }
    renderImport({ status: 'confirming', preview })
    expect(screen.getByText(`7 MCP servers: ${origins.slice(0, 5).join(', ')}, and 2 others`)).toBeInTheDocument()
    expect(screen.getByText('1 model with its own address: https://llm.example.com')).toBeInTheDocument()
  })
})

describe('the confirm step without attachments', () => {
  it('says the backup was made without them instead of that files are missing', () => {
    renderImport({ status: 'confirming', preview: archivePreview('excluded') })
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent('This backup was made without attachments.')
    expect(dialog).not.toHaveTextContent(/not in the file/)
  })

  it('names missing files when the backup included attachments', () => {
    renderImport({ status: 'confirming', preview: archivePreview(undefined) })
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      "2 attachments it refers to are not in the file, so they won't open.",
    )
  })
})

describe('ExportDialog', () => {
  it('stays closed until the save sink opens and the export writes', () => {
    renderExport(running({ kind: 'export', progress: { phase: 'preparing', done: 0, total: 0 } }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    cleanup()

    renderExport(running({ kind: 'export' }))
    expect(screen.getByRole('alertdialog', { name: 'Exporting your data' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Saving chats and settings… 1 of 4' })).toBeInTheDocument()
  })

  it('offers Stop until the file is handed over, and Close or Esc closes the dialog only', () => {
    const props = renderExport(running({ kind: 'export' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(props.onStop).toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(props.onClose).toHaveBeenCalled()
    cleanup()

    renderExport(running({ kind: 'export', canStop: false, progress: { phase: 'finishing', done: 0, total: 0 } }))
    expect(screen.getByText('Saving the file…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('ends with what the file holds, and Done clears it', () => {
    const props = renderExport(exported())
    expect(screen.getByRole('alertdialog', { name: 'Export saved' })).toBeInTheDocument()
    expect(counts()).toEqual({
      File: 'thunderbolt-export-2026-12-01.zip',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(props.onDismiss).toHaveBeenCalled()
  })

  it('names attachments it left out, and says when it failed', () => {
    renderExport(exported(3))
    expect(screen.getByText("3 attachments weren't on this device, so they aren't in the file.")).toBeInTheDocument()
    cleanup()

    renderExport({ status: 'failed', kind: 'export', message: 'There is not enough free space on this device.' })
    expect(screen.getByRole('alertdialog', { name: 'Export failed' })).toBeInTheDocument()
    expect(screen.getByText('There is not enough free space on this device.')).toBeInTheDocument()
  })

  it('never opens for an import or a chat export', () => {
    renderExport(running({ kind: 'chat-export' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    cleanup()
    renderExport(running({ kind: 'import', preview: backupPreview }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})

describe('transfer dialog surfaces', () => {
  afterEach(restoreViewport)

  /** The element that scrolls the step's body, which must not hold the title or the actions. */
  const scrollerOf = (surface: HTMLElement) => surface.querySelector<HTMLElement>('.overflow-y-auto')

  it('is a bottom sheet on mobile, with the title and the actions kept out of the scrolling body', async () => {
    forceMobileViewport()
    const props = renderImport({ status: 'confirming', preview: backupPreview })
    const sheet = screen.getByRole('alertdialog', { name: 'Import this backup?' })
    expect(sheet).toHaveAttribute('data-slot', 'drawer-content')
    expect(sheet).toHaveClass('max-h-[85dvh]')

    const scroller = scrollerOf(sheet)
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    const confirm = screen.getByRole('button', { name: 'Import' })
    expect(scroller).toHaveTextContent('This file contains 3 rows.')
    expect(scroller).not.toContainElement(cancel)
    expect(scroller).not.toContainElement(confirm)
    expect(scroller).not.toContainElement(screen.getByText('Import this backup?'))
    // Cancel first, so it sits nearest the bottom edge, and it's what the sheet focuses.
    expect(cancel.parentElement).toHaveClass('flex-col-reverse')
    expect(cancel.parentElement?.firstElementChild).toBe(cancel)
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(cancel).toHaveFocus()

    fireEvent.click(confirm)
    expect(props.onConfirm).toHaveBeenCalled()
    fireEvent.click(cancel)
    expect(props.onDismiss).toHaveBeenCalled()
  })

  it('keeps every step on the sheet on mobile, its testids and its focus included', async () => {
    forceMobileViewport()
    renderExport(running({ kind: 'export' }))
    const progress = screen.getByRole('alertdialog', { name: 'Exporting your data' })
    expect(progress).toHaveAttribute('data-slot', 'drawer-content')
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus()
    cleanup()

    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(screen.getByRole('alertdialog')).toHaveAttribute('data-slot', 'drawer-content')
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
  })

  it('closes a running job on Esc or a backdrop tap on the sheet, never dismissing it', async () => {
    forceMobileViewport()
    const props = renderExport(running({ kind: 'export' }))
    await act(async () => {
      await getClock().runAllAsync()
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onClose).toHaveBeenCalledTimes(1)

    // A swipe needs layout happy-dom doesn't do, but it closes through the same onOpenChange as these two.
    const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement
    fireEvent.pointerDown(backdrop, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseDown(backdrop, { button: 0 })
    fireEvent.pointerUp(backdrop, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseUp(backdrop, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(props.onClose).toHaveBeenCalledTimes(2)
    expect(props.onDismiss).not.toHaveBeenCalled()
  })

  it('returns focus to the opener once the sheet closes', async () => {
    forceMobileViewport()
    const opener = document.createElement('button')
    opener.textContent = 'Import Data'
    document.body.append(opener)
    try {
      const props = { ...handlers(), returnFocusTo: () => opener }
      const confirming: TransferJob = { status: 'confirming', preview: backupPreview }
      const { rerender } = render(<ImportDialog job={confirming} isClosed={false} {...props} />)
      await act(async () => {
        await getClock().runAllAsync()
      })
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()

      rerender(<ImportDialog job={{ status: 'idle' }} isClosed={false} {...props} />)
      await act(async () => {
        await getClock().runAllAsync()
      })
      expect(opener).toHaveFocus()
    } finally {
      opener.remove()
    }
  })

  it('stays an alert dialog on desktop, capped to the window with its actions out of the scrolling body', () => {
    renderImport({ status: 'confirming', preview: backupPreview })
    const dialog = screen.getByRole('alertdialog', { name: 'Import this backup?' })
    expect(dialog).toHaveAttribute('data-slot', 'alert-dialog-content')
    expect(dialog).toHaveClass('max-h-[calc(100dvh-2rem)]')
    const scroller = scrollerOf(dialog)
    expect(scroller).toHaveTextContent('This file contains 3 rows.')
    expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'Import' }))
    expect(scroller).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }))
  })
})
