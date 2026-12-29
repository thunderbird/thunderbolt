/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDatabaseInstance } from '@/db/database'
import { getClock } from '@/testing-library'
import { SyncingMessages } from './syncing-messages'

type Listener = { statusChanged?: (status: unknown) => void }

type FakeDatabase = {
  powerSyncInstance?: unknown
  reconnect?: () => Promise<void>
}

const makeStatus = (fraction: number | null) => ({
  connected: true,
  connecting: false,
  uploading: false,
  downloading: fraction !== null,
  hasSynced: true,
  lastSyncedAt: null,
  downloadProgress: fraction === null ? null : { downloadedFraction: fraction },
})

/** Attaches a fake PowerSync instance and `reconnect` to the singleton database for the test's duration. */
const withSyncStatus = async (
  fraction: number | null,
  run: (emit: (fraction: number | null) => void) => Promise<void>,
) => {
  const database = getDatabaseInstance() as unknown as FakeDatabase
  let listener: Listener | undefined
  database.powerSyncInstance = {
    currentStatus: makeStatus(fraction),
    registerListener: (next: Listener) => {
      listener = next
      return () => {}
    },
  }
  try {
    await run((next) => act(() => listener?.statusChanged?.(makeStatus(next))))
  } finally {
    delete database.powerSyncInstance
    delete database.reconnect
  }
}

const advance = (ms: number) => act(async () => getClock().tickAsync(ms))

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

afterEach(() => {
  cleanup()
})

describe('SyncingMessages', () => {
  it('shows the download percent outside the live region, which keeps a stable name', async () => {
    await withSyncStatus(0.42, async () => {
      render(<SyncingMessages />)
      expect(screen.getByText('Downloading messages… 42%')).toBeInTheDocument()
      const status = screen.getByRole('status', { name: 'Loading…' })
      expect(status).not.toHaveTextContent('42%')
    })
  })

  it('offers Retry only after 60 s without progress, and Retry reconnects', async () => {
    const database = getDatabaseInstance() as unknown as FakeDatabase
    let reconnectCalls = 0
    await withSyncStatus(0.3, async () => {
      database.reconnect = async () => {
        reconnectCalls += 1
      }
      render(<SyncingMessages />)
      await advance(59_000)
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
      await advance(1_000)
      fireEvent.click(screen.getByRole('button', { name: /Retry/ }))
      expect(reconnectCalls).toBe(1)
    })
  })

  it('restarts the stall timer when progress changes', async () => {
    await withSyncStatus(0.3, async (emit) => {
      render(<SyncingMessages />)
      await advance(59_000)
      emit(0.4)
      await advance(1_000)
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
      await advance(58_000)
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
      await advance(1_000)
      expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
    })
  })

  it('never offers Retry at 100 %, while the download is being applied', async () => {
    await withSyncStatus(1, async () => {
      render(<SyncingMessages />)
      await advance(120_000)
      expect(screen.getByText('Downloading messages… 100%')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    })
  })

  it('clamps a fraction above 1 to 100 %', async () => {
    await withSyncStatus(0.5, async (emit) => {
      render(<SyncingMessages />)
      emit(1.3)
      expect(screen.getByText('Downloading messages… 100%')).toBeInTheDocument()
      await advance(120_000)
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    })
  })

  it('shows no percent without a download in progress, and still offers Retry after 60 s', async () => {
    await withSyncStatus(null, async () => {
      render(<SyncingMessages />)
      expect(screen.queryByText(/Downloading messages/)).toBeNull()
      await advance(60_000)
      expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
    })
  })
})
