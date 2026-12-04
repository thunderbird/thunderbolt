/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveExportResult } from '@/dal/archive-export'
import { i18n } from '@/i18n'
import type { MessageDescriptor } from '@lingui/core'
import { msg, plural } from '@lingui/core/macro'
import { SaveError, saveErrorMessage } from './download'
import { loggableError } from './loggable-error'
import { openSaveSink, type SaveSink } from './save-sink'
import { isTransferBusy, startTransferJob, type StopEnding, type TransferContext } from './transfer-job'

/** The platform pieces an export entry point uses, so tests can supply them. */
export type ExportPlatformDeps = {
  openSaveSink: typeof openSaveSink
}

export const defaultExportPlatformDeps: ExportPlatformDeps = { openSaveSink }

export const transferBusyMessage = msg`Another export or import is still running.`

/**
 * Why an archive export failed, translated now; null for a cancel or a dismissed picker, which need no message.
 * `fallback` covers anything that isn't a save error.
 */
const describeArchiveExportError = (error: unknown, fallback: MessageDescriptor): string | null => {
  if (error instanceof Error && error.name === 'AbortError') {
    return null
  }
  console.error('Failed to export:', loggableError(error))
  return i18n._(error instanceof SaveError ? saveErrorMessage(error) : fallback)
}

type StartArchiveExport = {
  kind: 'export' | 'chat-export'
  filename: string
  deps: ExportPlatformDeps
  /** Writes the archive into the opened sink. */
  run: (sink: SaveSink, context: TransferContext) => Promise<ArchiveExportResult>
  fallback: MessageDescriptor
  /** `stopped` when the caller shows a stopped export (Settings); a chat export just ends. */
  stopEnding?: StopEnding
}

/**
 * Starts an archive export as the tab's transfer job. Call it synchronously from the click handler: it opens the
 * save sink before anything is awaited, because Chromium's picker needs the click's activation. Returns the
 * translated reason it didn't start (another job is running, so no picker opens), or null. If `run` fails before it
 * takes over the sink, a chunk that didn't load for instance, the sink is discarded (an export that fails later
 * discards it too; aborting a sink twice is harmless).
 */
export const startArchiveExport = ({
  kind,
  filename,
  deps,
  run,
  fallback,
  stopEnding,
}: StartArchiveExport): string | null => {
  if (isTransferBusy()) {
    return i18n._(transferBusyMessage)
  }
  const sink = deps.openSaveSink({ name: filename, mimeType: 'application/zip' })
  startTransferJob(
    kind,
    async (context) => {
      const opened = await sink
      try {
        return { kind, result: await run(opened, context) }
      } catch (error) {
        await opened.abort()
        throw error
      }
    },
    (error) => describeArchiveExportError(error, fallback),
    { stopEnding },
  )
  return null
}

/** What an export says about attachments that weren't on this device; null when none were missing. */
export const missingFromExport = (missing: number): string | null =>
  missing > 0
    ? plural(missing, {
        one: "Exported. # attachment wasn't on this device, so it isn't in the file.",
        other: "Exported. # attachments weren't on this device, so they aren't in the file.",
      })
    : null
