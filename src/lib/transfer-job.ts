/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The one export or import running in this tab. It lives outside React, so leaving Settings doesn't lose a running
 * job, and the sidebar's chat export and Settings can tell each other apart and refuse to overlap. Imports from the
 * DAL are types only, so the sidebar doesn't pull the archive code into the entry bundle.
 */

import type { ArchiveExportResult } from '@/dal/archive-export'
import type { ArchiveImportResult, ArchivePreview } from '@/dal/archive-import'
import type { ExportSummary, ImportResult } from '@/dal/import'
import { useSyncExternalStore } from 'react'

export type TransferKind = 'export' | 'chat-export' | 'import'

/** `finishing` hands the finished file over; reporting it makes the job one that can't be stopped. */
export type TransferProgress = {
  phase: 'preparing' | 'rows' | 'files' | 'finishing'
  done: number
  total: number
}

/** A checked import file waiting for the user to confirm. */
export type ImportPreview =
  | { source: 'json'; payload: unknown; summary: ExportSummary }
  | { source: 'archive'; archive: ArchivePreview }

/** The summary of a checked file, whichever format it is. */
export const importSummaryOf = (preview: ImportPreview): ExportSummary =>
  preview.source === 'json' ? preview.summary : preview.archive.summary

export type TransferOutcome =
  | { kind: 'export' | 'chat-export'; result: ArchiveExportResult }
  | { kind: 'import'; result: ImportResult | ArchiveImportResult; preview: ImportPreview }

export type TransferJob =
  | { status: 'idle' }
  | {
      status: 'running'
      kind: TransferKind
      progress: TransferProgress
      canStop: boolean
      stopping: boolean
      /** The confirmed file an import is writing; absent while it's still being checked, and for exports. */
      preview?: ImportPreview
    }
  | { status: 'confirming'; preview: ImportPreview }
  | { status: 'finished'; outcome: TransferOutcome }
  /** A Settings export the user stopped once it had started writing; its partial file is discarded. */
  | { status: 'stopped'; kind: TransferKind }
  /** `message` is translated when stored. `preview` is the confirmed file, when an import failed while writing. */
  | { status: 'failed'; kind: TransferKind; message: string; preview?: ImportPreview }

export type TransferContext = {
  report: (progress: TransferProgress) => void
  /** Aborted when an export is cancelled. */
  signal: AbortSignal
  /** True once an import is asked to stop; it stops between steps. */
  stopRequested: () => boolean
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
  stop: boolean
  pendingProgress: TransferProgress | null
  /** True when the user sent a Settings export or a confirmed import to the background, closing its dialog. */
  inBackground: boolean
} = { job: idle, controller: null, stop: false, pendingProgress: null, inBackground: false }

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

/** How a job that's stopped once running ends: `stopped`, which its owner shows, or quietly back to idle. */
export type StopEnding = 'stopped' | 'idle'

const run = async (
  kind: TransferKind,
  canStop: boolean,
  task: (context: TransferContext) => Promise<RunResult>,
  describeError: DescribeError,
  { preview, stopEnding = 'idle' }: { preview?: ImportPreview; stopEnding?: StopEnding } = {},
) => {
  const controller = new AbortController()
  store.controller = controller
  store.stop = false
  store.inBackground = false
  setJob({
    status: 'running',
    kind,
    progress: { phase: 'preparing', done: 0, total: 0 },
    canStop,
    stopping: false,
    preview,
  })
  try {
    const result = await task({ report, signal: controller.signal, stopRequested: () => store.stop })
    if (!result) {
      setJob(idle)
    } else if (isPreview(result)) {
      setJob({ status: 'confirming', preview: result })
    } else {
      setJob({ status: 'finished', outcome: result })
    }
  } catch (error) {
    if (stopEnding === 'stopped' && controller.signal.aborted) {
      setJob({ status: 'stopped', kind })
      return
    }
    const message = describeError(error)
    setJob(message === null ? idle : { status: 'failed', kind, message, preview })
  } finally {
    store.controller = null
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

/** Whether the user sent the running or finished job's dialog to the background, for reading outside React. */
export const getTransferInBackground = (): boolean => store.inBackground

/** Whether the user sent the job's dialog to the background, re-rendering on every change. */
export const useTransferInBackground = (): boolean =>
  useSyncExternalStore(subscribeToTransferJob, getTransferInBackground)

/** Closes or reopens a Settings export's or confirmed import's dialog; the job keeps running either way. */
export const setTransferInBackground = (inBackground: boolean): void => {
  store.inBackground = inBackground
  emit()
}

/** The current job, re-rendering on every change. */
export const useTransferJob = (): TransferJob => useSyncExternalStore(subscribeToTransferJob, getTransferJob)

/** True while a job runs or an import waits for confirmation. */
export const isTransferBusy = (): boolean => store.job.status === 'running' || store.job.status === 'confirming'

/**
 * Starts a job unless one is busy, returning whether it started. An export can be cancelled (its signal aborts); an
 * import checks its file first and can't be stopped while it does.
 */
export const startTransferJob = (
  kind: TransferKind,
  task: (context: TransferContext) => Promise<RunResult>,
  describeError: DescribeError,
  { stopEnding }: { stopEnding?: StopEnding } = {},
): boolean => {
  if (isTransferBusy()) {
    return false
  }
  void run(kind, kind !== 'import', task, describeError, { stopEnding })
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
  // An archive, a full backup or a single chat, writes in batches a stop can come between; a JSON file is one
  // transaction.
  const canStop = job.preview.source === 'archive'
  void run('import', canStop, (context) => task(job.preview, context), describeError, { preview: job.preview })
  return true
}

/** Cancels an export at once, unless it's already saving its file, or asks an import to stop after its current step. */
export const stopTransferJob = (): void => {
  const job = store.job
  if (job.status !== 'running' || !job.canStop) {
    return
  }
  if (job.kind === 'import') {
    store.stop = true
    setJob({ ...job, stopping: true })
    return
  }
  store.controller?.abort(new DOMException('The export was cancelled.', 'AbortError'))
}

/**
 * Clears a finished, stopped or failed job, or discards an import waiting for confirmation, and forgets that its
 * dialog was sent to the background.
 */
export const dismissTransferJob = (): void => {
  if (store.job.status !== 'running') {
    store.inBackground = false
    setJob(idle)
  }
}
