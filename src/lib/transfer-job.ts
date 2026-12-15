/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The one export or import running in this tab. It lives outside React, so leaving Settings doesn't lose a running
 * job, and the sidebar's chat export and Settings can tell each other apart and refuse to overlap. Imports from the
 * DAL are types only, so the sidebar doesn't pull the archive code into the entry bundle.
 */

import type { ConversationSelection } from '@/lib/conversation-import/read-files'
import type { ConversationImportResult } from '@/lib/conversation-import/write-files'
import type { ArchiveExportResult } from '@/dal/archive-export'
import type { ArchiveImportResult, ArchivePreview } from '@/dal/archive-import'
import type { ExportSummary, ImportResult } from '@/dal/import'
import { useSyncExternalStore } from 'react'

export type TransferKind = 'export' | 'chat-export' | 'import'

/** `finishing` hands the finished file over; reporting it makes the job one that can't be cancelled. */
export type TransferProgress = {
  phase: 'preparing' | 'rows' | 'files' | 'finishing'
  done: number
  total: number
}

/** A checked import file waiting for the user to confirm. */
export type ImportPreview =
  | { source: 'json'; payload: unknown; summary: ExportSummary }
  | ConversationSelection
  | { source: 'archive'; archive: ArchivePreview }

/** The summary of a checked file, whichever format it is. */
export const importSummaryOf = (preview: ImportPreview): ExportSummary =>
  preview.source === 'archive' ? preview.archive.summary : preview.summary

export type TransferOutcome =
  | { kind: 'export' | 'chat-export'; result: ArchiveExportResult }
  | { kind: 'import'; result: ImportResult | ArchiveImportResult | ConversationImportResult; preview: ImportPreview }

export type TransferJob =
  | { status: 'idle' }
  | {
      status: 'running'
      kind: TransferKind
      progress: TransferProgress
      /** True for an export that hasn't handed its file over yet. */
      canStop: boolean
      /** The confirmed file an import is writing; absent while it's still being checked, and for exports. */
      preview?: ImportPreview
    }
  | { status: 'confirming'; preview: ImportPreview }
  | { status: 'finished'; outcome: TransferOutcome }
  /** `message` is translated when stored. `preview` is the confirmed file, when an import failed while writing. */
  | { status: 'failed'; kind: TransferKind; message: string; preview?: ImportPreview }

export type TransferContext = {
  report: (progress: TransferProgress) => void
  /** Aborted when an export is cancelled. */
  signal: AbortSignal
}

/** What a run resolves to: an outcome, a preview to confirm, or null when it ended without one (a dismissed picker). */
type RunResult = TransferOutcome | ImportPreview | null

/** The translated message for a run's error, or null to end the job quietly. */
type DescribeError = (error: unknown) => string | null

const listeners = new Set<() => void>()
const idle: TransferJob = { status: 'idle' }
const store: {
  job: TransferJob
  controller: AbortController | null
  /** Settles once the running job has ended and released its files. */
  settled: Promise<void> | null
  pendingProgress: TransferProgress | null
} = { job: idle, controller: null, settled: null, pendingProgress: null }

const emit = () => listeners.forEach((listener) => listener())

const setJob = (job: TransferJob) => {
  store.job = job
  store.pendingProgress = null
  emit()
}

/** Progress arrives often while statuses change rarely, so progress is coalesced into one emit per tick. */
const report = (progress: TransferProgress) => {
  if (store.job.status !== 'running') {
    return
  }
  // Once an export hands its file over there is nothing left to cancel, and its own outcome must stand, so this
  // takes effect at once rather than with the next coalesced emit.
  if (progress.phase === 'finishing') {
    setJob({ ...store.job, progress, canStop: false })
    return
  }
  const scheduled = store.pendingProgress !== null
  store.pendingProgress = progress
  if (scheduled) {
    return
  }
  queueMicrotask(() => {
    const pending = store.pendingProgress
    if (pending && store.job.status === 'running') {
      setJob({ ...store.job, progress: pending })
    }
  })
}

const isPreview = (result: TransferOutcome | ImportPreview): result is ImportPreview => 'source' in result

const run = (
  kind: TransferKind,
  canStop: boolean,
  task: (context: TransferContext) => Promise<RunResult>,
  describeError: DescribeError,
  options: { preview?: ImportPreview } = {},
) => {
  store.settled = runJob(kind, canStop, task, describeError, options)
}

const runJob = async (
  kind: TransferKind,
  canStop: boolean,
  task: (context: TransferContext) => Promise<RunResult>,
  describeError: DescribeError,
  { preview }: { preview?: ImportPreview } = {},
) => {
  const controller = new AbortController()
  store.controller = controller
  setJob({
    status: 'running',
    kind,
    progress: { phase: 'preparing', done: 0, total: 0 },
    canStop,
    preview,
  })
  try {
    const result = await task({ report, signal: controller.signal })
    if (!result) {
      setJob(idle)
    } else if (isPreview(result)) {
      setJob({ status: 'confirming', preview: result })
    } else {
      setJob({ status: 'finished', outcome: result })
    }
  } catch (error) {
    const message = describeError(error)
    setJob(message === null ? idle : { status: 'failed', kind, message, preview })
  } finally {
    store.controller = null
    store.settled = null
  }
}

/** The current job, for reading outside React. */
export const getTransferJob = (): TransferJob => store.job

/** Calls `listener` on every change to the job. Returns the unsubscribe. */
export const subscribeToTransferJob = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The current job, re-rendering on every change. */
export const useTransferJob = (): TransferJob => useSyncExternalStore(subscribeToTransferJob, getTransferJob)

/** True while a job runs or an import waits for confirmation. */
export const isTransferBusy = (): boolean => store.job.status === 'running' || store.job.status === 'confirming'

/** Starts a job unless one is busy, returning whether it started. An export can be cancelled (its signal aborts). */
export const startTransferJob = (
  kind: TransferKind,
  task: (context: TransferContext) => Promise<RunResult>,
  describeError: DescribeError,
): boolean => {
  if (isTransferBusy()) {
    return false
  }
  run(kind, kind !== 'import', task, describeError)
  return true
}

/** Runs the confirmed import of the preview waiting for confirmation. Returns false when nothing is waiting. */
export const confirmTransferJob = (
  task: (preview: ImportPreview, context: TransferContext) => Promise<TransferOutcome>,
  describeError: DescribeError,
): boolean => {
  const job = store.job
  if (job.status !== 'confirming') {
    return false
  }
  run('import', false, (context) => task(job.preview, context), describeError, { preview: job.preview })
  return true
}

/** Cancels an export at once, unless it's already saving its file. */
export const stopTransferJob = (): void => {
  const job = store.job
  if (job.status !== 'running' || !job.canStop) {
    return
  }
  store.controller?.abort(new DOMException('The export was cancelled.', 'AbortError'))
}

/** Stops a running export and resolves once it has discarded its partial file. Resolves at once when none runs. */
export const stopTransferJobAndWait = async (): Promise<void> => {
  stopTransferJob()
  await store.settled
}

/** Clears a finished or failed job, or discards an import waiting for confirmation. */
export const dismissTransferJob = (): void => {
  if (store.job.status !== 'running') {
    setJob(idle)
  }
}
