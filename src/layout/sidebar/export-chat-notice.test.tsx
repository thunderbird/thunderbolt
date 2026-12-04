/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { dismissTransferJob, getTransferJob, startTransferJob, stopTransferJob } from '@/lib/transfer-job'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ExportChatNotice } from './export-chat-notice'

const flush = () => act(() => new Promise((resolve) => setImmediate(resolve)))

const cancellable = (kind: 'chat-export' | 'export') =>
  startTransferJob(
    kind,
    ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    () => null,
  )

afterEach(async () => {
  stopTransferJob()
  await flush()
  dismissTransferJob()
  cleanup()
})

describe('ExportChatNotice', () => {
  it('dismisses its own error without clearing a failure Settings still has to show', async () => {
    startTransferJob(
      'import',
      async () => Promise.reject(new Error('bad file')),
      () => 'Settings failure',
    )
    await flush()
    const onDismiss = mock()
    render(<ExportChatNotice errorMessage="Another export or import is still running." onDismiss={onDismiss} />)

    expect(
      screen.getAllByText("Couldn't export the chat: Another export or import is still running.")[0],
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))

    expect(onDismiss).toHaveBeenCalled()
    expect(getTransferJob()).toEqual({ status: 'failed', kind: 'import', message: 'Settings failure' })
  })

  it('clears a failed chat export when dismissed', async () => {
    startTransferJob(
      'chat-export',
      async () => Promise.reject(new Error('x')),
      () => 'Saving failed',
    )
    await flush()
    render(<ExportChatNotice errorMessage={null} onDismiss={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('shows a running chat export with a Cancel that ends it', async () => {
    cancellable('chat-export')
    render(<ExportChatNotice errorMessage={null} onDismiss={() => {}} />)
    expect(screen.getByRole('progressbar', { name: 'Preparing…' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('offers no dismiss while a chat export runs, and no Cancel once the file is being saved', async () => {
    const controls: {
      report?: (progress: { phase: 'finishing'; done: number; total: number }) => void
      end?: () => void
    } = {}
    startTransferJob(
      'chat-export',
      ({ report }) =>
        new Promise((_, reject) => {
          controls.report = report
          controls.end = () => reject(new DOMException('ended', 'AbortError'))
        }),
      () => null,
    )
    render(<ExportChatNotice errorMessage={null} onDismiss={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Dismiss notification' })).not.toBeInTheDocument()

    act(() => controls.report?.({ phase: 'finishing', done: 0, total: 0 }))
    expect(screen.getByText('Saving the file…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    controls.end?.()
    await flush()
  })

  it('never shows a full export', () => {
    cancellable('export')
    render(<ExportChatNotice errorMessage={null} onDismiss={() => {}} />)
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('says which attachments a finished chat export left out', async () => {
    startTransferJob(
      'chat-export',
      async () => ({
        kind: 'chat-export',
        result: { name: 'a.zip', files: 0, missingFiles: 2, stats: { chats: 0, messages: 0, bytes: 0 } },
      }),
      () => null,
    )
    await flush()
    render(<ExportChatNotice errorMessage={null} onDismiss={() => {}} />)
    expect(
      screen.getByText("Exported. 2 attachments weren't on this device, so they aren't in the file."),
    ).toBeInTheDocument()
  })
})
