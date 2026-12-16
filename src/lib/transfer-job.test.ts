/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  confirmTransferJob,
  dismissTransferJob,
  getTransferJob,
  isTransferBusy,
  startTransferJob,
  stopTransferJob,
  subscribeToTransferJob,
  type ImportPreview,
  type TransferContext,
  type TransferOutcome,
} from './transfer-job'

const exportOutcome: TransferOutcome = {
  kind: 'export',
  result: { name: 'a.zip', files: 0, missingFiles: 0 },
}
/** Archive previews of a full backup and of one chat; the store reads only their `source`. */
const archivePreview = { source: 'archive', archive: { plan: { copy: null } } } as ImportPreview
const jsonPreview: ImportPreview = {
  source: 'json',
  payload: {},
  summary: {
    totalRows: 0,
    exportedAtLabel: null,
    sourceEmail: null,
    accountMismatch: false,
    chat: null,
    memoryContent: null,
    sensitive: null,
  },
}

/** A task that waits until it's released, exposing its context. */
const controllable = <T>() => {
  const handle: { context: TransferContext | null; release: (value: T) => void; fail: (error: unknown) => void } = {
    context: null,
    release: () => {},
    fail: () => {},
  }
  const task = (context: TransferContext) =>
    new Promise<T>((resolve, reject) => {
      handle.context = context
      handle.release = resolve
      handle.fail = reject
      context.signal.addEventListener('abort', () => reject(context.signal.reason))
    })
  return { handle, task }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

afterEach(async () => {
  stopTransferJob()
  await flush()
  dismissTransferJob()
})

describe('transfer job', () => {
  it('runs one job at a time and finishes with its outcome', async () => {
    const { handle, task } = controllable<TransferOutcome>()
    expect(startTransferJob('export', task, () => 'failed')).toBe(true)
    expect(isTransferBusy()).toBe(true)
    expect(
      startTransferJob(
        'import',
        async () => null,
        () => 'failed',
      ),
    ).toBe(false)

    handle.release(exportOutcome)
    await flush()
    expect(getTransferJob()).toEqual({ status: 'finished', outcome: exportOutcome })
    expect(isTransferBusy()).toBe(false)
  })

  it('coalesces progress reports and drops them once the job ends', async () => {
    const { handle, task } = controllable<TransferOutcome>()
    const emits: string[] = []
    const unsubscribe = subscribeToTransferJob(() => emits.push(getTransferJob().status))
    startTransferJob('export', task, () => 'failed')
    emits.length = 0
    handle.context?.report({ phase: 'rows', done: 1, total: 3 })
    handle.context?.report({ phase: 'rows', done: 2, total: 3 })
    await flush()
    expect(emits).toEqual(['running'])
    const job = getTransferJob()
    expect(job.status === 'running' && job.progress).toEqual({ phase: 'rows', done: 2, total: 3 })
    unsubscribe()
  })

  it('ends a cancelled export quietly back in idle', async () => {
    const { task } = controllable<TransferOutcome>()
    startTransferJob('export', task, () => null)
    stopTransferJob()
    await flush()
    expect(getTransferJob()).toEqual({ status: 'idle' })
    expect(isTransferBusy()).toBe(false)
  })

  it('ends an export whose picker was dismissed quietly, since nothing was stopped', async () => {
    startTransferJob(
      'export',
      async () => Promise.reject(new DOMException('dismissed', 'AbortError')),
      () => null,
    )
    await flush()
    expect(getTransferJob()).toEqual({ status: 'idle' })
  })

  it('never offers a stop for an import, whose confirmed write runs to the end', async () => {
    const { handle, task } = controllable<ImportPreview>()
    startTransferJob('import', task, () => 'failed')
    await flush()
    expect(
      confirmTransferJob(
        async () => exportOutcome,
        () => 'failed',
      ),
    ).toBe(false)
    handle.release(archivePreview)
    await flush()
    expect(getTransferJob().status).toBe('confirming')

    const writing = controllable<TransferOutcome>()
    confirmTransferJob(
      (_preview, context) => writing.task(context),
      () => 'failed',
    )
    const job = getTransferJob()
    expect(job.status === 'running' && job.canStop).toBe(false)
    stopTransferJob()
    expect(writing.handle.context?.signal.aborted).toBe(false)
    writing.handle.release({
      kind: 'import',
      result: { schemaVersion: 1, tables: {}, ignoredTableNames: [], skippedSecrets: 0 },
      preview: archivePreview,
    })
    await flush()
    expect(getTransferJob().status).toBe('finished')
  })

  it('counts an import waiting for confirmation as busy, until dismissed', async () => {
    startTransferJob(
      'import',
      async () => jsonPreview,
      () => 'failed',
    )
    await flush()
    expect(getTransferJob()).toEqual({ status: 'confirming', preview: jsonPreview })
    expect(isTransferBusy()).toBe(true)
    expect(
      startTransferJob(
        'export',
        async () => exportOutcome,
        () => 'failed',
      ),
    ).toBe(false)
    dismissTransferJob()
    expect(isTransferBusy()).toBe(false)
  })

  it('stores the translated failure', async () => {
    startTransferJob(
      'import',
      async () => Promise.reject(new Error('boom')),
      () => 'Translated failure',
    )
    await flush()
    expect(getTransferJob()).toEqual({ status: 'failed', kind: 'import', message: 'Translated failure' })
  })

  it('ignores a cancel once an export is saving its file, so its own outcome stands', async () => {
    const { handle, task } = controllable<TransferOutcome>()
    startTransferJob('export', task, () => 'failed')
    handle.context?.report({ phase: 'finishing', done: 0, total: 0 })
    stopTransferJob()
    expect(handle.context?.signal.aborted).toBe(false)
    await flush()
    stopTransferJob()
    expect(handle.context?.signal.aborted).toBe(false)
    handle.fail(new Error('disk full'))
    await flush()
    expect(getTransferJob()).toEqual({ status: 'failed', kind: 'export', message: 'failed' })
  })
})
