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
  getTransferInBackground,
  setTransferInBackground,
  stopTransferJob,
  subscribeToTransferJob,
  type ImportPreview,
  type TransferContext,
  type TransferOutcome,
} from './transfer-job'

const exportOutcome: TransferOutcome = {
  kind: 'export',
  result: { name: 'a.zip', files: 0, missingFiles: 0, stats: { chats: 0, messages: 0, bytes: 0 } },
}
/** Archive previews of a full backup and of one chat; the store reads only their `source`. */
const archivePreview = { source: 'archive', archive: { plan: { chat: null } } } as ImportPreview
const chatArchivePreview = { source: 'archive', archive: { plan: { chat: {} } } } as ImportPreview
const jsonPreview: ImportPreview = {
  source: 'json',
  payload: {},
  summary: {
    totalRows: 0,
    exportedAtLabel: null,
    sourceEmail: null,
    accountMismatch: false,
    chat: null,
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

  it('ends a stopped job as its starter chose: stopped, or quietly back to idle', async () => {
    const settings = controllable<TransferOutcome>()
    startTransferJob('export', settings.task, () => 'failed', { stopEnding: 'stopped' })
    stopTransferJob()
    await flush()
    expect(getTransferJob()).toEqual({ status: 'stopped', kind: 'export' })
    expect(isTransferBusy()).toBe(false)
    dismissTransferJob()

    const chat = controllable<TransferOutcome>()
    startTransferJob('chat-export', chat.task, () => null)
    stopTransferJob()
    await flush()
    expect(getTransferJob()).toEqual({ status: 'idle' })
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

  it('sends a job to the background and back, and forgets that once a new job starts or the result is cleared', async () => {
    const emits = { count: 0 }
    const unsubscribe = subscribeToTransferJob(() => {
      emits.count += 1
    })
    const first = controllable<TransferOutcome>()
    startTransferJob('export', first.task, () => 'failed')
    emits.count = 0
    setTransferInBackground(true)
    expect(getTransferInBackground()).toBe(true)
    setTransferInBackground(false)
    expect(getTransferInBackground()).toBe(false)
    setTransferInBackground(true)
    // Each change re-renders the dialog and the Settings row.
    expect(emits.count).toBe(3)
    first.handle.release(exportOutcome)
    await flush()
    expect(getTransferInBackground()).toBe(true)

    dismissTransferJob()
    expect(getTransferInBackground()).toBe(false)
    setTransferInBackground(true)
    startTransferJob(
      'export',
      async () => exportOutcome,
      () => 'failed',
    )
    expect(getTransferInBackground()).toBe(false)
    unsubscribe()
    await flush()
  })

  it('asks an import to stop instead of aborting it', async () => {
    const { handle, task } = controllable<ImportPreview>()
    startTransferJob('import', task, () => 'failed')
    await flush()
    expect(
      confirmTransferJob(
        async () => exportOutcome,
        () => 'failed',
      ),
    ).toBe(false)
    expect(getTransferJob().status).toBe('running')
    handle.release(archivePreview)
    await flush()
    expect(getTransferJob().status).toBe('confirming')

    const writing = controllable<TransferOutcome>()
    expect(
      confirmTransferJob(
        (_preview, context) => writing.task(context),
        () => 'failed',
      ),
    ).toBe(true)
    stopTransferJob()
    expect(writing.handle.context?.stopRequested()).toBe(true)
    expect(writing.handle.context?.signal.aborted).toBe(false)
    const job = getTransferJob()
    expect(job.status === 'running' && job.stopping).toBe(true)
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

  it('offers no stop for a JSON import, which is one transaction, but does for an archive', async () => {
    startTransferJob(
      'import',
      async () => jsonPreview,
      () => 'failed',
    )
    await flush()
    const writing = controllable<TransferOutcome>()
    confirmTransferJob(
      (_preview, context) => writing.task(context),
      () => 'failed',
    )
    const job = getTransferJob()
    expect(job.status === 'running' && job.canStop).toBe(false)
    stopTransferJob()
    expect(writing.handle.context?.stopRequested()).toBe(false)
    writing.handle.release({
      kind: 'import',
      result: { schemaVersion: 1, tables: {}, ignoredTableNames: [], skippedSecrets: 0 },
      preview: jsonPreview,
    })
    await flush()

    startTransferJob(
      'import',
      async () => archivePreview,
      () => 'failed',
    )
    await flush()
    const archiveWriting = controllable<TransferOutcome>()
    confirmTransferJob(
      (_preview, context) => archiveWriting.task(context),
      () => 'failed',
    )
    const archiveJob = getTransferJob()
    expect(archiveJob.status === 'running' && archiveJob.canStop).toBe(true)
    archiveWriting.handle.release({
      kind: 'import',
      result: { schemaVersion: 1, tables: {}, ignoredTableNames: [], skippedSecrets: 0 },
      preview: archivePreview,
    })
    await flush()
  })

  it('offers a stop for a single-chat archive too, which is written in batches', async () => {
    startTransferJob(
      'import',
      async () => chatArchivePreview,
      () => 'failed',
    )
    await flush()
    const writing = controllable<TransferOutcome>()
    confirmTransferJob(
      (_preview, context) => writing.task(context),
      () => 'failed',
    )
    const job = getTransferJob()
    expect(job.status === 'running' && job.canStop).toBe(true)
    stopTransferJob()
    expect(writing.handle.context?.stopRequested()).toBe(true)
    writing.handle.release({
      kind: 'import',
      result: { schemaVersion: 1, tables: {}, ignoredTableNames: [], skippedSecrets: 0 },
      preview: chatArchivePreview,
    })
    await flush()
  })
})
