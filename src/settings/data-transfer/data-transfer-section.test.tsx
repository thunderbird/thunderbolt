/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { canManageAgent } from '@/components/settings/agents/agent-permissions'
import type { AuthClient } from '@/contexts'
import { customRowToAgent } from '@/dal/agents'
import { getSettingsRecords, updateSettings } from '@/dal'
import { buildTestArchive, clearAttachmentStore, createMemorySink, jsonLines } from '@/test-utils/archive-fixtures'
import { exportFormat, exportSchemaVersion } from '@/dal/export'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { agentsTable, chatThreadsTable } from '@/db/tables'
import type { SaveSink } from '@/lib/save-sink'
import type { ExportPlatformDeps } from '@/lib/start-archive-export'
import {
  confirmTransferJob,
  dismissTransferJob,
  getTransferJob,
  startTransferJob,
  stopTransferJob,
  type ImportPreview,
  type TransferOutcome,
} from '@/lib/transfer-job'
import { getClock } from '@/testing-library'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import '@testing-library/jest-dom'
import { openZip, readEntryBlob } from '@/lib/zip'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ReactNode } from 'react'
import { DataTransferSection } from './data-transfer-section'

const authedSession = {
  user: { id: 'user-1', email: 'a@b.com', name: 'Alice', isAnonymous: false },
}

const webDeps = (openSaveSink: ExportPlatformDeps['openSaveSink']): ExportPlatformDeps => ({
  openSaveSink,
})

const renderSection = (authClient: AuthClient, deps?: ExportPlatformDeps) => {
  const TestProvider = createTestProvider({ authClient })
  const Wrapper = ({ children }: { children: ReactNode }) => <TestProvider>{children}</TestProvider>
  return render(<DataTransferSection deps={deps} />, { wrapper: Wrapper })
}

/** Lets real async work (SQLite, fake IndexedDB, zip.js streams) run until `done` holds. */
const settle = async (done: () => boolean) => {
  await act(async () => {
    const deadline = performance.now() + 3000
    while (!done() && performance.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve))
      await getClock().runAllAsync()
    }
  })
}

/** Opens the options step, then starts the export from it. */
const clickExport = async (options: { withoutAttachments?: boolean } = {}) => {
  fireEvent.click(screen.getByRole('button', { name: 'Export Your Data' }))
  const dialog = screen.getByRole('alertdialog', { name: 'Export your data' })
  if (options.withoutAttachments) {
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Include attachments' }))
  }
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Export' }))
  })
}

const idleJob = () => getTransferJob().status !== 'running'

/** True once a running export has opened its file and reported progress, which is when its dialog opens. */
const isWriting = () => {
  const job = getTransferJob()
  return job.status === 'running' && job.progress.phase !== 'preparing'
}

const pickFile = async (container: HTMLElement, file: File) => {
  await act(async () => {
    fireEvent.change(container.querySelector('[data-testid="import-data-file"]')!, { target: { files: [file] } })
  })
  await settle(idleJob)
}

const confirmImport = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  })
  await settle(idleJob)
}

const chatFile = (user: { id: string; email: string | null }) =>
  new File(
    [
      JSON.stringify({
        format: exportFormat,
        schemaVersion: exportSchemaVersion,
        kind: 'chat',
        user,
        tables: {
          chat_threads: [{ id: 'thread-1', title: 'Trip plan', deletedAt: null }],
          chat_messages: [
            { id: 'm1', chatThreadId: 'thread-1', role: 'user', parentId: null, deletedAt: null },
            { id: 'm2', chatThreadId: 'thread-1', role: 'assistant', parentId: 'm1', deletedAt: null },
          ],
        },
      }),
    ],
    'chat.json',
    { type: 'application/json' },
  )

const pickChat = async (container: HTMLElement, file: File) => {
  await pickFile(container, file)
  expect(screen.getByText('Import this chat?')).toBeInTheDocument()
  expect(screen.getByText(/This file contains the chat “Trip plan” with 2 messages\./)).toBeInTheDocument()
}

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)

describe('DataTransferSection', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await clearAttachmentStore()
  })

  afterEach(async () => {
    stopTransferJob()
    await settle(idleJob)
    dismissTransferJob()
    cleanup()
  })

  it('previews and imports ChatGPT ZIP conversations through the shared transfer job', async () => {
    const { container } = renderSection(createMockAuthClient({ session: authedSession }))
    const file = await buildTestArchive([
      {
        name: 'conversations.json',
        text: JSON.stringify([
          {
            id: 'source',
            title: 'From ChatGPT',
            current_node: 'user',
            mapping: {
              user: {
                parent: null,
                message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Hello'] } },
              },
            },
          },
        ]),
      },
    ])
    await pickFile(container, file)
    const preview = screen.getByRole('alertdialog', { name: 'Import 1 conversation from ChatGPT?' })
    expect(within(preview).getByText('Messages', { selector: 'dt' }).parentElement).toHaveTextContent('1')
    expect(screen.queryByText(/Rows that share an ID/)).not.toBeInTheDocument()
    expect(screen.queryByText(/This file contains the chat/)).not.toBeInTheDocument()
    await confirmImport()
    expect(screen.getByRole('heading', { name: 'Conversations imported' })).toBeInTheDocument()
    expect(screen.getByText('Chats', { selector: 'dt' }).parentElement).toHaveTextContent('1')
    expect((await getDb().select().from(chatThreadsTable)).map((thread) => thread.title)).toContain('From ChatGPT')
  })

  it('says why the export file could not be saved, in plain words', async () => {
    const objectUrls = spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('No space left on device (os error 28)')
    })
    try {
      renderSection(createMockAuthClient({ session: null }))

      await clickExport()
      await settle(idleJob)

      expect(screen.getByRole('alertdialog', { name: 'Export failed' })).toHaveTextContent(
        'There is not enough free space on this device.',
      )
    } finally {
      objectUrls.mockRestore()
    }
  })

  it('asks what to include before opening the picker, with attachments on and a size', async () => {
    const openSaveSink = mock(async (): Promise<SaveSink> => createMemorySink().sink)
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    fireEvent.click(screen.getByRole('button', { name: 'Export Your Data' }))

    const dialog = screen.getByRole('alertdialog', { name: 'Export your data' })
    expect(within(dialog).getByRole('switch', { name: 'Include attachments' })).toBeChecked()
    expect(openSaveSink).not.toHaveBeenCalled()
    await settle(() => within(dialog).queryByText(/^Up to /) !== null)
    expect(within(dialog).getByText(/^Up to /)).toBeInTheDocument()
  })

  it('opens nothing when the options step is cancelled', async () => {
    const openSaveSink = mock(async (): Promise<SaveSink> => createMemorySink().sink)
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    fireEvent.click(screen.getByRole('button', { name: 'Export Your Data' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: 'Export your data' })).getByRole('button', { name: 'Cancel' }),
    )

    expect(screen.queryByRole('alertdialog', { name: 'Export your data' })).not.toBeInTheDocument()
    expect(openSaveSink).not.toHaveBeenCalled()
  })

  it('leaves the attachments out when the box is unchecked', async () => {
    const memory = createMemorySink()
    const openSaveSink = mock(async (): Promise<SaveSink> => memory.sink)
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    await clickExport({ withoutAttachments: true })
    await settle(idleJob)

    const { entries, close } = await openZip(memory.toFile())
    const manifest = JSON.parse(
      await (await readEntryBlob(entries.find(({ filename }) => filename === 'manifest.json')!)).text(),
    )
    await close()
    expect(manifest.attachments).toBe('excluded')
  })

  it('streams the export into the picked file, named for today, as a ZIP', async () => {
    const memory = createMemorySink()
    const openSaveSink = mock(async (_request: { name: string; mimeType: string }): Promise<SaveSink> => memory.sink)
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    await clickExport()
    expect(openSaveSink.mock.calls[0][0]).toMatchObject({ mimeType: 'application/zip' })
    expect(openSaveSink.mock.calls[0][0].name).toMatch(/^thunderbolt-export-\d{4}-\d{2}-\d{2}\.zip$/)
    await settle(idleJob)

    expect(memory.state.finished).toBe(true)
    expect(screen.getByRole('alertdialog', { name: 'Export saved' })).toHaveTextContent('test.zip')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('shows Exporting… on the button and opens the dialog only once the save picker answers', async () => {
    const memory = createMemorySink()
    const picked: { open: (sink: SaveSink) => void } = { open: () => {} }
    const openSaveSink = mock(() => new Promise<SaveSink>((resolve) => (picked.open = resolve)))
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    await clickExport()
    expect(screen.getByRole('button', { name: 'Export Your Data' })).toHaveTextContent('Exporting…')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    picked.open(memory.sink)
    await settle(idleJob)
    expect(screen.getByRole('alertdialog', { name: 'Export saved' })).toBeInTheDocument()
  })

  it('opens nothing and says nothing when the save picker is dismissed', async () => {
    const openSaveSink = mock(async (): Promise<SaveSink> => {
      throw new DOMException('The user aborted a request.', 'AbortError')
    })
    renderSection(createMockAuthClient({ session: authedSession }), webDeps(openSaveSink))

    await clickExport()
    await settle(idleJob)

    // The picker opened and was dismissed: the button is back, with nothing opened or said.
    expect(openSaveSink).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Export Your Data' })).toHaveTextContent('Export My Data')
    expect(screen.getByRole('button', { name: 'Export Your Data' })).toBeEnabled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('stops a running export from its dialog, and returns to idle', async () => {
    const gate: { release: () => void; fail: (error: unknown) => void } = { release: () => {}, fail: () => {} }
    const sink: SaveSink = {
      isInMemory: false,
      writable: new WritableStream<Uint8Array>({
        // Holds the first chunk written once the dialog is open, until the export is stopped.
        write: () =>
          isWriting()
            ? new Promise<void>((resolve, reject) => Object.assign(gate, { release: resolve, fail: reject }))
            : Promise.resolve(),
      }),
      finish: async () => 'never.zip',
      abort: async () => gate.fail(new DOMException('stopped', 'AbortError')),
    }
    renderSection(
      createMockAuthClient({ session: authedSession }),
      webDeps(async () => sink),
    )

    await clickExport()
    await settle(() => screen.queryByRole('alertdialog', { name: 'Exporting your data' }) !== null)
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    await settle(idleJob)

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('keeps an export running once its dialog is closed, then shows the result', async () => {
    const gate: { release: () => void; held: boolean } = { release: () => {}, held: false }
    const chunks: Uint8Array[] = []
    const sink: SaveSink = {
      isInMemory: false,
      writable: new WritableStream<Uint8Array>({
        write: async (chunk) => {
          chunks.push(chunk)
          if (isWriting() && !gate.held) {
            gate.held = true
            await new Promise<void>((resolve) => (gate.release = resolve))
          }
        },
      }),
      finish: async () => 'backup.zip',
      abort: async () => {},
    }
    renderSection(
      createMockAuthClient({ session: authedSession }),
      webDeps(async () => sink),
    )

    await clickExport()
    await settle(() => screen.queryByRole('alertdialog', { name: 'Exporting your data' }) !== null)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(getTransferJob().status).toBe('running')

    fireEvent.click(screen.getByRole('button', { name: 'Show export progress' }))
    expect(screen.getByRole('alertdialog', { name: 'Exporting your data' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show export progress' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    gate.release()
    await settle(idleJob)
    expect(screen.getByRole('alertdialog', { name: 'Export saved' })).toBeInTheDocument()
  })

  it('keeps a confirmed import running once its dialog is closed, and shows the result when it ends', async () => {
    const preview: ImportPreview = {
      source: 'json',
      payload: {},
      summary: {
        totalRows: 3,
        exportedAtLabel: null,
        sourceEmail: null,
        accountMismatch: false,
        chat: null,
        memoryContent: null,
        sensitive: null,
      },
    }
    const finished: TransferOutcome = {
      kind: 'import',
      preview,
      result: {
        schemaVersion: 1,
        tables: { chat_threads: { upserted: 1 } },
        ignoredTableNames: [],
        skippedSecrets: 0,
        files: { restored: 1, alreadyPresent: 0, missing: 1 },
      },
    }
    const held: { release: (outcome: TransferOutcome) => void } = { release: () => {} }
    startTransferJob(
      'import',
      async () => preview,
      () => 'failed',
    )
    // Released even when an assertion fails, so a held import can't block the tests after this one.
    try {
      renderSection(createMockAuthClient({ session: null }))
      await settle(() => getTransferJob().status === 'confirming')
      await act(async () => {
        confirmTransferJob(
          () => new Promise<TransferOutcome>((resolve) => (held.release = resolve)),
          () => 'failed',
        )
      })
      expect(screen.getByRole('alertdialog', { name: 'Importing your backup' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      await act(() => getClock().runAllAsync())
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(getTransferJob().status).toBe('running')
    } finally {
      held.release(finished)
    }
    await settle(idleJob)
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')

    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    await act(() => getClock().runAllAsync())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Import Your Data' }))
  })

  it('opens no file while another export or import runs, and says so', async () => {
    const openSaveSink = mock(async (): Promise<SaveSink> => createMemorySink().sink)
    startTransferJob(
      'chat-export',
      ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', reject)),
      () => null,
    )
    renderSection(createMockAuthClient({ session: null }), webDeps(openSaveSink))

    await clickExport()

    expect(openSaveSink).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Another export or import is still running.')
  })

  it('imports an agent without an account as manageable local data', async () => {
    const { container } = renderSection(createMockAuthClient({ session: null }))
    const backup = new File(
      [
        JSON.stringify({
          format: exportFormat,
          schemaVersion: exportSchemaVersion,
          tables: {
            agents: [
              {
                id: 'restored-agent',
                name: 'Restored agent',
                type: 'remote-acp',
                transport: 'websocket',
                url: 'wss://local-agent.example/ws',
                userId: 'previous-owner',
              },
            ],
          },
        }),
      ],
      'backup.json',
      { type: 'application/json' },
    )

    await pickFile(container, backup)
    expect(screen.getByText(/1 agent/)).toBeInTheDocument()
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')

    const restored = await getDb().select().from(agentsTable).get()
    expect(restored?.userId).toBeNull()
    expect(canManageAgent(customRowToAgent(restored!), null)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  const overLimitNotice = 'Memory is over the limit. You can shorten it in Settings → Memory.'
  it.each([
    { memory: 'x'.repeat(6145), notice: overLimitNotice },
    // Escaping makes this one too long for the model below 6 KiB.
    { memory: '<'.repeat(2000), notice: overLimitNotice },
    // Over the 24 KiB Compact input bound: the same notice, since it names no action.
    { memory: 'x'.repeat(25_000), notice: overLimitNotice },
    { memory: 'Prefers tea.', notice: null },
  ])(
    'keeps imported memory intact and says where to shorten it when it is over the limit',
    async ({ memory, notice }) => {
      const { container } = renderSection(createMockAuthClient({ session: null }))
      const backup = new File(
        [
          JSON.stringify({
            format: exportFormat,
            schemaVersion: exportSchemaVersion,
            tables: { settings: [{ key: 'memory_content', value: memory }] },
          }),
        ],
        'backup.json',
        { type: 'application/json' },
      )
      await pickFile(container, backup)
      await confirmImport()
      const dialog = screen.getByRole('alertdialog')
      expect(dialog).toHaveTextContent('Backup imported')
      expect(dialog.textContent?.includes('Memory is over the limit')).toBe(notice !== null)
      if (notice) {
        expect(dialog).toHaveTextContent(notice)
      }
      const stored = await getSettingsRecords(getDb(), ['memory_content'])
      expect(stored.find((setting) => setting.key === 'memory_content')?.value).toBe(memory)
    },
  )

  it('says nothing about memory for a chat file, even when the account already holds oversized memory', async () => {
    await updateSettings(getDb(), { memory_content: 'x'.repeat(7000) })
    const { container } = renderSection(createMockAuthClient({ session: authedSession }))
    await pickChat(container, chatFile({ id: authedSession.user.id, email: authedSession.user.email }))
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported the chat “Trip plan”.')
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent('Memory is over the limit')
  })

  it('shows Checking file… on Import Data while a picked file is checked', async () => {
    const { container } = renderSection(createMockAuthClient({ session: null }))
    const file = chatFile({ id: '', email: null })
    const held: { release: () => void } = { release: () => {} }
    // Holds the first read of the file, so the check is still running when the button is looked at.
    const slice = file.slice.bind(file)
    Object.defineProperty(file, 'slice', {
      value: (...args: Parameters<Blob['slice']>) => {
        const part = slice(...args)
        Object.defineProperty(part, 'arrayBuffer', {
          value: async () => {
            await new Promise<void>((resolve) => (held.release = resolve))
            return slice(...args).arrayBuffer()
          },
        })
        return part
      },
    })
    await act(async () => {
      fireEvent.change(container.querySelector('[data-testid="import-data-file"]')!, { target: { files: [file] } })
    })
    expect(screen.getByRole('button', { name: 'Import Your Data' })).toHaveTextContent('Checking file…')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    held.release()
    await settle(idleJob)
    expect(screen.getByRole('alertdialog', { name: 'Import this chat?' })).toBeInTheDocument()
  })

  it('shows a failed import in the dialog, and a refused file under Import Data', async () => {
    const { container } = renderSection(createMockAuthClient({ session: null }))
    const broken = new File(
      [
        JSON.stringify({
          format: exportFormat,
          schemaVersion: exportSchemaVersion,
          // An agent without a name fails its NOT NULL constraint when written.
          tables: { agents: [{ id: 'agent-1', type: 'remote-acp', transport: 'websocket', url: 'wss://x' }] },
        }),
      ],
      'backup.json',
      { type: 'application/json' },
    )
    await pickFile(container, broken)
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Import failed')
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Failed to import data.')
  })

  it('replaces a chat exported by this account, in one sentence', async () => {
    const { container } = renderSection(createMockAuthClient({ session: authedSession }))
    await pickChat(container, chatFile({ id: authedSession.user.id, email: authedSession.user.email }))

    expect(
      screen.getByText(/it's updated with the file's version and synced to your other devices\./),
    ).toBeInTheDocument()
    expect(screen.queryByText(/adds a copy/)).not.toBeInTheDocument()
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported the chat “Trip plan”.')
    expect((await getDb().select().from(chatThreadsTable)).map((row) => row.id)).toEqual(['thread-1'])
  })

  it('copies a chat from another account and says only that', async () => {
    const { container } = renderSection(createMockAuthClient({ session: authedSession }))
    await pickChat(container, chatFile({ id: 'other-user', email: 'other@example.com' }))

    expect(screen.getByText(/Importing it adds a copy of this chat\./)).toBeInTheDocument()
    expect(screen.getByText('This chat was exported by a different account (other@example.com).')).toBeInTheDocument()
    expect(screen.queryByText(/it's updated/)).not.toBeInTheDocument()
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported a copy of the chat “Trip plan”.')
    expect((await getDb().select().from(chatThreadsTable)).map((row) => row.id)).not.toContain('thread-1')
  })

  it('copies a chat imported while signed out, even one exported signed out', async () => {
    const { container } = renderSection(createMockAuthClient({ session: null }))
    await pickChat(container, chatFile({ id: '', email: null }))

    expect(screen.getByText(/Importing it adds a copy of this chat\./)).toBeInTheDocument()
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported a copy of the chat “Trip plan”.')
  })

  it('imports an archive and reports its attachments apart from the rows', async () => {
    const id = '00000000-0000-4000-8000-000000000001'
    const archive = await buildTestArchive([
      {
        name: 'manifest.json',
        text: JSON.stringify({
          format: 'thunderbolt-export',
          schemaVersion: 2,
          exportedAt: '2026-11-28T00:00:00Z',
          user: {},
        }),
      },
      { name: 'rows/chat_threads/000001.jsonl', text: jsonLines([{ id: 'thread-1', title: 'Trip' }]) },
      {
        name: 'rows/chat_messages/000001.jsonl',
        text: jsonLines([
          {
            id: 'm1',
            chatThreadId: 'thread-1',
            role: 'user',
            parts: [{ type: 'data-attachment', data: { localFileId: id } }],
          },
        ]),
      },
      { name: `files/${id}`, bytes: new TextEncoder().encode('hello') },
      {
        name: 'files.jsonl',
        text: jsonLines([{ id, filename: 'a.txt', mimeType: 'text/plain', size: 5, createdAt: 1 }]),
      },
    ])
    const { container } = renderSection(createMockAuthClient({ session: null }))

    await pickFile(container, new File([archive], 'backup.zip', { type: 'application/zip' }))
    expect(screen.getByText(/It also holds 1 attachment/)).toBeInTheDocument()
    expect(screen.getByText(/Import the same file again to finish\./)).toBeInTheDocument()
    await confirmImport()

    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Backup imported')
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/Files restored\s*1/)
  })

  it('says a chat archive, written in batches too, can be finished by importing it again', async () => {
    const archive = await buildTestArchive([
      {
        name: 'manifest.json',
        text: JSON.stringify({
          format: 'thunderbolt-export',
          schemaVersion: 2,
          exportedAt: '2026-11-28T00:00:00Z',
          user: {},
          kind: 'chat',
        }),
      },
      { name: 'rows/chat_threads/000001.jsonl', text: jsonLines([{ id: 'thread-1', title: 'Trip' }]) },
      {
        name: 'rows/chat_messages/000001.jsonl',
        text: jsonLines([{ id: 'm1', chatThreadId: 'thread-1', role: 'user', parts: [] }]),
      },
    ])
    const { container } = renderSection(createMockAuthClient({ session: null }))

    await pickFile(container, new File([archive], 'chat.zip', { type: 'application/zip' }))
    expect(screen.getByRole('alertdialog', { name: 'Import this chat?' })).toBeInTheDocument()
    expect(screen.getByText(/Import the same file again to finish\./)).toBeInTheDocument()
    await confirmImport()
    expect(screen.getByTestId('import-data-success')).toHaveTextContent('Imported a copy of the chat “Trip”.')
  })

  it('says why an archive was refused', async () => {
    const archive = await buildTestArchive([
      {
        name: 'manifest.json',
        text: JSON.stringify({ format: 'thunderbolt-export', schemaVersion: 3, exportedAt: '', user: {} }),
      },
    ])
    const { container } = renderSection(createMockAuthClient({ session: null }))

    await pickFile(container, new File([archive], 'backup.zip'))

    expect(screen.getByRole('alert')).toHaveTextContent(
      /made by a newer version of .+\. Update the app, then try again\./,
    )
  })
})
