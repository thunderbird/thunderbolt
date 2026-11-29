/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMemorySink } from '@/test-utils/archive-fixtures'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { msg } from '@lingui/core/macro'
import type { SaveSink } from './save-sink'
import { startArchiveExport, type ExportPlatformDeps } from './start-archive-export'
import { dismissTransferJob, getTransferJob, startTransferJob, stopTransferJob } from './transfer-job'

const flush = () => new Promise((resolve) => setImmediate(resolve))
const fallback = msg`Failed to export data.`

const depsWith = (sink: SaveSink): ExportPlatformDeps & { openSaveSink: ReturnType<typeof mock> } => ({
  openSaveSink: mock(async () => sink),
})

afterEach(async () => {
  stopTransferJob()
  await flush()
  dismissTransferJob()
})

describe('startArchiveExport', () => {
  it('discards the opened file when the export fails before taking it over, a chunk that did not load say', async () => {
    const memory = createMemorySink()
    const refused = startArchiveExport({
      kind: 'chat-export',
      filename: 'a.zip',
      deps: depsWith(memory.sink),
      fallback,
      run: async () => {
        throw new TypeError('Failed to fetch dynamically imported module')
      },
    })
    await flush()

    expect(refused).toBeNull()
    expect(memory.state.aborted).toBe(true)
    expect(getTransferJob()).toEqual({ status: 'failed', kind: 'chat-export', message: 'Failed to export data.' })
  })

  it('opens nothing and says why while another job runs', async () => {
    const running = { finish: () => {} }
    startTransferJob(
      'import',
      () => new Promise<null>((resolve) => (running.finish = () => resolve(null))),
      () => null,
    )
    const deps = depsWith(createMemorySink().sink)
    const refused = startArchiveExport({
      kind: 'export',
      filename: 'a.zip',
      deps,
      fallback,
      run: async () => ({ name: 'a', files: 0, missingFiles: 0, stats: { chats: 0, messages: 0, bytes: 0 } }),
    })

    expect(refused).toBe('Another export or import is still running.')
    expect(deps.openSaveSink).not.toHaveBeenCalled()
    running.finish()
    await flush()
  })

  it('says its fallback for an unexpected failure, and ends quietly on a cancel', async () => {
    startArchiveExport({
      kind: 'export',
      filename: 'a.zip',
      deps: depsWith(createMemorySink().sink),
      fallback,
      run: async () => {
        throw new Error('boom')
      },
    })
    await flush()
    expect(getTransferJob()).toEqual({ status: 'failed', kind: 'export', message: 'Failed to export data.' })

    dismissTransferJob()
    startArchiveExport({
      kind: 'export',
      filename: 'a.zip',
      deps: depsWith(createMemorySink().sink),
      fallback,
      run: async () => {
        throw new DOMException('cancelled', 'AbortError')
      },
    })
    await flush()
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })
})
