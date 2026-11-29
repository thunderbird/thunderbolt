/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveImportResult } from '@/dal/archive-import'
import type { ExportSummary } from '@/dal/import'
import type { ImportPreview, TransferJob } from '@/lib/transfer-job'
import '@testing-library/jest-dom'
import { getClock } from '@/testing-library'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ExportDialog } from './export-dialog'
import { ImportDialog } from './import-dialog'
import { TransferStatusRow } from './transfer-status-row'

const summary = (chat: ExportSummary['chat'] = null): ExportSummary => ({
  totalRows: 3,
  exportedAtLabel: null,
  sourceEmail: null,
  accountMismatch: false,
  chat,
  sensitive: null,
})

const backupPreview: ImportPreview = { source: 'json', payload: {}, summary: summary() }

const running = (overrides: Partial<Extract<TransferJob, { status: 'running' }>>): TransferJob => ({
  status: 'running',
  kind: 'import',
  progress: { phase: 'rows', done: 1, total: 4 },
  canStop: true,
  stopping: false,
  ...overrides,
})

const imported = (
  files: ArchiveImportResult['files'],
  stopped = false,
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
      stopped,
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
      stats: { chats: 2, messages: 40, bytes: 1_500_000 },
    },
  },
})

const handlers = () => ({
  onStop: mock(),
  onRunInBackground: mock(),
  onDismiss: mock(),
  onConfirm: mock(),
  returnFocusTo: () => null,
})

const renderImport = (job: TransferJob, inBackground = false) => {
  const props = handlers()
  render(<ImportDialog job={job} inBackground={inBackground} {...props} />)
  return props
}

const renderExport = (job: TransferJob, inBackground = false) => {
  const props = handlers()
  render(<ExportDialog job={job} inBackground={inBackground} {...props} />)
  return props
}

/** Whether the status row shows the warning glyph rather than the check: its path is TriangleAlert's outline. */
const showsWarning = () => screen.getByRole('status').querySelector('path[d^="m21.73 18-8-14"]') !== null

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

  it('shows a confirmed import running, with Stop only while it can stop', () => {
    const props = renderImport(running({ preview: backupPreview }))
    expect(screen.getByRole('alertdialog', { name: 'Importing your backup' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Restoring chats and settings… 1 of 4' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(props.onStop).toHaveBeenCalled()
    cleanup()

    renderImport(running({ preview: backupPreview, canStop: false }))
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('disables Stop once asked to stop, and says so', () => {
    renderImport(running({ preview: backupPreview, stopping: true }))
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled()
  })

  it('moves focus into the dialog on every step that has no Cancel', () => {
    renderImport(running({ preview: backupPreview }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run in background' }))
    cleanup()
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Done' }))
  })

  it('sends a running import to the background with its button or Esc', () => {
    const props = renderImport(running({ preview: backupPreview }))
    fireEvent.click(screen.getByRole('button', { name: 'Run in background' }))
    expect(props.onRunInBackground).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(props.onRunInBackground).toHaveBeenCalledTimes(2)
    expect(props.onDismiss).not.toHaveBeenCalled()
  })

  it('stays closed while a file is checked, or while the import runs in the background', () => {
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

  it('names files the backup lacked, in one sentence', () => {
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 3 }))
    expect(screen.getByText("3 files weren't in the backup, so they won't open.")).toBeInTheDocument()
  })

  it('says how many saved keys it left out, only when it left some out', () => {
    renderImport(imported({ restored: 0, alreadyPresent: 0, missing: 1 }, false, backupPreview, 2))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent(
      "1 file wasn't in the backup, so it won't open. 2 saved keys didn't match their connections and weren't imported.",
    )
    cleanup()
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/saved key/)
  })

  it('says a stopped import can be finished, and a failed one why it failed, without counts', () => {
    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }, true))
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Import stopped')
    expect(screen.getByText('What it restored stays. Import the same file again to finish.')).toBeInTheDocument()
    cleanup()

    renderImport({ status: 'failed', kind: 'import', message: 'Failed to import data.', preview: backupPreview })
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Import failed')
    expect(screen.getByText('Failed to import data.')).toBeInTheDocument()
    expect(document.querySelector('dl')).toBeNull()
  })

  it('names a chat in its headline and leaves out the chat count', () => {
    const chat = { title: 'Trip plan', messageCount: 2, isCopy: true }
    renderImport(
      imported({ restored: 0, alreadyPresent: 0, missing: 0 }, false, {
        source: 'json',
        payload: {},
        summary: summary(chat),
      }),
    )
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported a copy of the chat “Trip plan”.')
    expect(counts()).not.toHaveProperty('Chats')
  })
})

describe('the confirm step', () => {
  it('names the origins the summary kept and counts the other servers', () => {
    const origins = ['a', 'b', 'c', 'd', 'e'].map((name) => `https://${name}.example.com`)
    const preview: ImportPreview = {
      source: 'json',
      payload: {},
      summary: {
        ...summary(),
        sensitive: {
          mcpServers: { count: 7, origins, otherCount: 2 },
          providerConnections: 0,
          modelsWithOwnUrl: { count: 1, origins: ['https://llm.example.com'], otherCount: 0 },
          agents: 0,
          secrets: 0,
        },
      },
    }
    renderImport({ status: 'confirming', preview })
    expect(screen.getByText(`7 MCP servers: ${origins.join(', ')}, and 2 others`)).toBeInTheDocument()
    expect(screen.getByText('1 model with its own address: https://llm.example.com')).toBeInTheDocument()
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

  it('offers Stop until the file is handed over, and Run in background or Esc closes it', () => {
    const props = renderExport(running({ kind: 'export' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(props.onStop).toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(props.onRunInBackground).toHaveBeenCalled()
    cleanup()

    renderExport(running({ kind: 'export', canStop: false, progress: { phase: 'finishing', done: 0, total: 0 } }))
    expect(screen.getByText('Saving the file…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  it('ends with what the file holds, and Done clears it', () => {
    const props = renderExport(exported())
    expect(screen.getByRole('alertdialog', { name: 'Export saved' })).toBeInTheDocument()
    expect(counts()).toEqual({
      Chats: '2',
      Messages: '40',
      Files: '3',
      File: 'thunderbolt-export-2026-12-01.zip',
      Size: expect.stringContaining('1.5'),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(props.onDismiss).toHaveBeenCalled()
  })

  it('names attachments it left out, and says when it stopped or failed', () => {
    renderExport(exported(3))
    expect(screen.getByText("3 attachments weren't on this device, so they aren't in the file.")).toBeInTheDocument()
    cleanup()

    renderExport({ status: 'stopped', kind: 'export' })
    expect(screen.getByRole('alertdialog', { name: 'Export stopped' })).toBeInTheDocument()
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
    expect(screen.getByRole('button', { name: 'Run in background' })).toHaveFocus()
    cleanup()

    renderImport(imported({ restored: 1, alreadyPresent: 0, missing: 0 }))
    expect(screen.getByRole('alertdialog')).toHaveAttribute('data-slot', 'drawer-content')
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
  })

  it('sends a running job to the background on Esc or a backdrop tap on the sheet, never dismissing it', async () => {
    forceMobileViewport()
    const props = renderExport(running({ kind: 'export' }))
    await act(async () => {
      await getClock().runAllAsync()
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onRunInBackground).toHaveBeenCalledTimes(1)

    // A swipe needs layout happy-dom doesn't do, but it closes through the same onOpenChange as these two.
    const backdrop = document.querySelector('[data-slot="drawer-overlay"]') as HTMLElement
    fireEvent.pointerDown(backdrop, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseDown(backdrop, { button: 0 })
    fireEvent.pointerUp(backdrop, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseUp(backdrop, { button: 0 })
    fireEvent.click(backdrop, { button: 0 })
    expect(props.onRunInBackground).toHaveBeenCalledTimes(2)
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
      const { rerender } = render(<ImportDialog job={confirming} inBackground={false} {...props} />)
      await act(async () => {
        await getClock().runAllAsync()
      })
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()

      rerender(<ImportDialog job={{ status: 'idle' }} inBackground={false} {...props} />)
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

describe('TransferStatusRow', () => {
  it('shows nothing while the dialog is open', () => {
    render(<TransferStatusRow kind="export" job={running({ kind: 'export' })} inBackground={false} onShow={() => {}} />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('reopens a job running in the background with Show', () => {
    const onShow = mock()
    render(<TransferStatusRow kind="import" job={running({ preview: backupPreview })} inBackground onShow={onShow} />)
    expect(screen.getByText('Restoring chats and settings… 1 of 4')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Restoring chats and settings… 1 of 4' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(onShow).toHaveBeenCalled()
  })

  it('reopens a result that arrived in the background with View details', () => {
    const onShow = mock()
    render(<TransferStatusRow kind="export" job={exported()} inBackground onShow={onShow} />)
    expect(screen.getByText('Export saved.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(onShow).toHaveBeenCalled()
  })

  it('belongs to one kind of job only', () => {
    const { container, rerender } = render(
      <TransferStatusRow kind="import" job={exported()} inBackground onShow={() => {}} />,
    )
    expect(container).toBeEmptyDOMElement()
    rerender(<TransferStatusRow kind="export" job={exported()} inBackground onShow={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent('Export saved.')

    rerender(
      <TransferStatusRow kind="export" job={running({ preview: backupPreview })} inBackground onShow={() => {}} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('puts an import result in one line, warning when it stopped, failed or left files out', () => {
    const onShow = mock()
    const { rerender } = render(
      <TransferStatusRow
        kind="import"
        job={imported({ restored: 1, alreadyPresent: 0, missing: 0 })}
        inBackground
        onShow={onShow}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Import finished.')
    expect(showsWarning()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    expect(onShow).toHaveBeenCalled()

    rerender(
      <TransferStatusRow
        kind="import"
        job={imported({ restored: 1, alreadyPresent: 0, missing: 2 })}
        inBackground
        onShow={onShow}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Import finished.')
    expect(showsWarning()).toBe(true)

    rerender(
      <TransferStatusRow
        kind="import"
        job={imported({ restored: 1, alreadyPresent: 0, missing: 0 }, true)}
        inBackground
        onShow={onShow}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Import stopped.')
    expect(showsWarning()).toBe(true)

    rerender(
      <TransferStatusRow
        kind="import"
        job={{ status: 'failed', kind: 'import', message: 'Failed to import data.', preview: backupPreview }}
        inBackground
        onShow={onShow}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Import failed.')
  })

  it('makes no live region of a running job, which would announce every batch', () => {
    render(<TransferStatusRow kind="import" job={running({ preview: backupPreview })} inBackground onShow={() => {}} />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
