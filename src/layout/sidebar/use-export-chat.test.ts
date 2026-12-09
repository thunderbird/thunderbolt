/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { getDb } from '@/db/database'
import { chatThreadsTable } from '@/db/tables'
import { createMemorySink } from '@/test-utils/archive-fixtures'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { SaveSink } from '@/lib/save-sink'
import { dismissTransferJob, getTransferJob, startTransferJob, stopTransferJob } from '@/lib/transfer-job'
import { openZip, readEntryBlob } from '@/lib/zip'
import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ExportPlatformDeps } from '@/lib/start-archive-export'
import { useExportChat } from './use-export-chat'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

const chat = { id: 'thread-1', title: 'Trip plan' }

/** Lets real async work (SQLite, fake IndexedDB, zip.js streams) run until `done` holds. The fake clock drives none of it. */
const settle = async (done: () => boolean) => {
  await act(async () => {
    const deadline = performance.now() + 3000
    while (!done() && performance.now() < deadline) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  })
}

describe('useExportChat', () => {
  let createObjectUrlSpy: ReturnType<typeof spyOn>
  let revokeObjectUrlSpy: ReturnType<typeof spyOn>
  let appendChildSpy: ReturnType<typeof spyOn>
  let consoleErrorSpy: ReturnType<typeof spyOn>

  beforeEach(async () => {
    await resetTestDatabase()
    createObjectUrlSpy = spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:test/chat')
    revokeObjectUrlSpy = spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    appendChildSpy = spyOn(document.body, 'appendChild')
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    stopTransferJob()
    dismissTransferJob()
    createObjectUrlSpy.mockRestore()
    revokeObjectUrlSpy.mockRestore()
    appendChildSpy.mockRestore()
    consoleErrorSpy.mockRestore()
  })

  const renderExportChat = (deps: ExportPlatformDeps) =>
    renderHook(() => useExportChat(getDb(), { id: 'user-1', email: 'u1@example.com' }, deps))

  describe('as a ZIP', () => {
    it('holds the chat for the options step until it starts or is cancelled', () => {
      const { result } = renderExportChat({
        openSaveSink: mock(async (): Promise<SaveSink> => createMemorySink().sink),
      })

      act(() => result.current.requestExport(chat))
      expect(result.current.pendingChat).toEqual(chat)
      act(() => result.current.cancelExport())
      expect(result.current.pendingChat).toBeNull()
    })

    it('leaves the attachments out of the file when asked', async () => {
      await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title: 'Trip plan' })
      const memory = createMemorySink()
      const { result } = renderExportChat({ openSaveSink: mock(async (): Promise<SaveSink> => memory.sink) })

      act(() => result.current.startExport(chat, false))
      await settle(() => getTransferJob().status !== 'running')

      const { entries, close } = await openZip(memory.toFile())
      await close()
      const manifest = entries.find(({ filename }) => filename === 'manifest.json')!
      expect(JSON.parse(await (await readEntryBlob(manifest)).text()).attachments).toBe('excluded')
    })

    it('opens the save picker at once under the chat title, then exports as the transfer job', async () => {
      await getDb().insert(chatThreadsTable).values({ id: 'thread-1', title: 'Trip plan' })
      const memory = createMemorySink()
      const openSaveSink = mock(async (_request: { name: string; mimeType: string }): Promise<SaveSink> => memory.sink)
      const { result } = renderExportChat({ openSaveSink })

      act(() => result.current.requestExport(chat))
      act(() => result.current.startExport(chat, true))

      expect(openSaveSink).toHaveBeenCalledTimes(1)
      expect(openSaveSink.mock.calls[0][0].name).toMatch(/^thunderbolt-chat-Trip plan-\d{4}-\d{2}-\d{2}\.zip$/)
      await settle(() => getTransferJob().status !== 'running')
      expect(getTransferJob().status).toBe('finished')
      expect(memory.state.finished).toBe(true)
      expect(result.current.errorMessage).toBeNull()
    })

    it('opens nothing and says so while another export or import runs', () => {
      const openSaveSink = mock(async (): Promise<SaveSink> => createMemorySink().sink)
      startTransferJob(
        'export',
        ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', reject)),
        () => null,
      )
      const { result } = renderExportChat({ openSaveSink })

      act(() => result.current.requestExport(chat))
      act(() => result.current.startExport(chat, true))

      expect(openSaveSink).not.toHaveBeenCalled()
      expect(result.current.errorMessage).toBe('Another export or import is still running.')
    })

    it('stores no refusal while a chat export already runs, whose own card is answer enough', () => {
      const openSaveSink = mock(async (): Promise<SaveSink> => createMemorySink().sink)
      startTransferJob(
        'chat-export',
        ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', reject)),
        () => null,
      )
      const { result } = renderExportChat({ openSaveSink })

      act(() => result.current.requestExport(chat))
      act(() => result.current.startExport(chat, true))

      expect(openSaveSink).not.toHaveBeenCalled()
      expect(result.current.errorMessage).toBeNull()
    })
  })
})
