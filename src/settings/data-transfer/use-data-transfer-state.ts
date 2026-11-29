/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAuth, useDatabase } from '@/contexts'
import { importUserData, summarizeExportEnvelope } from '@/dal'
import { exportArchive } from '@/dal/archive-export'
import { importArchive, inspectArchive } from '@/dal/archive-import'
import { i18n } from '@/i18n'
import { useFormatters } from '@/i18n/use-formatters'
import { getDeviceId } from '@/lib/auth-token'
import { useAppName } from '@/lib/branding-selectors'
import { exportFilenameFor } from '@/lib/export-download'
import { readImportFile } from '@/lib/import-upload'
import { trackEvent } from '@/lib/posthog'
import { clearStagedExports } from '@/lib/save-sink'
import {
  defaultExportPlatformDeps,
  startArchiveExport,
  transferBusyMessage,
  type ExportPlatformDeps,
} from '@/lib/start-archive-export'
import {
  confirmTransferJob,
  dismissTransferJob,
  startTransferJob,
  setTransferInBackground,
  stopTransferJob,
  useTransferInBackground,
  useTransferJob,
  type ImportPreview,
  type TransferJob,
} from '@/lib/transfer-job'
import { msg } from '@lingui/core/macro'
import { useReducer, useRef, type ChangeEvent } from 'react'
import { runningInDialog } from './transfer-dialog-job'
import { describeImportError, NotAnExportError } from './transfer-messages'

type LocalState = { exportError: string | null; importError: string | null }

/** What happened, for the feedback Settings keeps itself. Jobs keep their own. */
type LocalEvent =
  | { type: 'EXPORT_REQUESTED' }
  | { type: 'EXPORT_REFUSED'; message: string }
  | { type: 'IMPORT_REQUESTED' }
  | { type: 'IMPORT_REFUSED'; message: string }

const localReducer = (state: LocalState, event: LocalEvent): LocalState => {
  switch (event.type) {
    case 'EXPORT_REQUESTED':
      return { ...state, exportError: null }
    case 'EXPORT_REFUSED':
      return { ...state, exportError: event.message }
    case 'IMPORT_REQUESTED':
      return { ...state, importError: null }
    case 'IMPORT_REFUSED':
      return { ...state, importError: event.message }
  }
}

const exportFailed = msg`Failed to export data.`

const initialLocalState: LocalState = { exportError: null, importError: null }

/** The job as Settings shows it: the sidebar's chat export is never shown here. */
const settingsJob = (job: TransferJob): TransferJob =>
  (job.status === 'running' || job.status === 'failed') && job.kind === 'chat-export'
    ? { status: 'idle' }
    : job.status === 'finished' && job.outcome.kind === 'chat-export'
      ? { status: 'idle' }
      : job

/**
 * State and actions for Settings → Preferences → Data. Every platform streams the export as a ZIP archive with
 * attachments, and reads both that and the older JSON files.
 */
export const useDataTransferState = (deps: ExportPlatformDeps = defaultExportPlatformDeps) => {
  const appName = useAppName()
  const formatters = useFormatters()
  const db = useDatabase()
  const { data: session } = useAuth().useSession()
  const job = settingsJob(useTransferJob())
  const inBackground = useTransferInBackground()
  const [local, dispatch] = useReducer(localReducer, initialLocalState)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const accountIdentity = { id: session?.user?.id ?? null, email: session?.user?.email ?? null }
  const attributedTo = { id: session?.user?.id ?? '', email: session?.user?.email ?? null }
  const importingUser = () => ({ ...accountIdentity, deviceId: getDeviceId() })
  const describeImport = (error: unknown) => describeImportError(error, appName, formatters)

  /** Runs synchronously up to the save picker, which needs the click's activation. */
  const handleExport = () => {
    dispatch({ type: 'EXPORT_REQUESTED' })
    const refused = startArchiveExport({
      kind: 'export',
      filename: exportFilenameFor(new Date()),
      deps,
      fallback: exportFailed,
      // The dialog says an export was stopped.
      stopEnding: 'stopped',
      run: async (sink, { report, signal }) => {
        const result = await exportArchive(db, { kind: 'full' }, attributedTo, sink, report, signal)
        trackEvent('settings_data_export')
        return result
      },
    })
    if (refused) {
      dispatch({ type: 'EXPORT_REFUSED', message: refused })
    }
  }

  const handleImportClick = () => {
    dispatch({ type: 'IMPORT_REQUESTED' })
    if (job.status === 'finished' || job.status === 'stopped' || job.status === 'failed') {
      dismissTransferJob()
    }
    fileInputRef.current?.click()
  }

  const handleFileSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Reset the input value so re-picking the same file fires `change` again.
    event.target.value = ''
    if (!file) {
      return
    }
    dispatch({ type: 'IMPORT_REQUESTED' })
    const started = startTransferJob(
      'import',
      async (): Promise<ImportPreview> => {
        // A staged export would count against the space the import needs.
        await clearStagedExports().catch((error: unknown) => console.warn('Could not clear staged exports:', error))
        const picked = await readImportFile(file)
        if (picked.source === 'archive') {
          return { source: 'archive', archive: await inspectArchive(picked.file, importingUser()) }
        }
        const summary = summarizeExportEnvelope(picked.payload, accountIdentity)
        if (!summary) {
          throw new NotAnExportError()
        }
        return { source: 'json', payload: picked.payload, summary }
      },
      describeImport,
    )
    if (!started) {
      dispatch({ type: 'IMPORT_REFUSED', message: i18n._(transferBusyMessage) })
    }
  }

  const handleConfirmImport = () => {
    confirmTransferJob(async (preview, { report, stopRequested }) => {
      const result =
        preview.source === 'json'
          ? await importUserData(db, preview.payload, importingUser())
          : await importArchive(db, preview.archive, importingUser(), { report, stopRequested })
      trackEvent('settings_data_import')
      return { kind: 'import', result, preview }
    }, describeImport)
  }

  const exportRunning = job.status === 'running' && job.kind === 'export'
  const importRunning = job.status === 'running' && job.kind === 'import'
  const failed = job.status === 'failed' ? job : null

  return {
    job,
    fileInputRef,
    isExporting: exportRunning,
    isImporting: importRunning,
    /** True while a picked file is checked, before the confirm dialog opens. */
    isCheckingFile: importRunning && !runningInDialog(job, 'import'),
    // An export's own failure shows in its dialog; only a refusal to start shows here.
    exportError: local.exportError,
    // A failure while the file was checked shows here; one after it was confirmed shows in the import dialog.
    importError: local.importError ?? (failed?.kind === 'import' && !failed.preview ? failed.message : null),
    inBackground,
    handleExport,
    handleImportClick,
    handleFileSelected,
    handleConfirmImport,
    handleStop: stopTransferJob,
    /** Cancels a file waiting for confirmation, or clears a finished transfer once its result has been read. */
    handleDismissTransfer: dismissTransferJob,
    handleRunInBackground: () => setTransferInBackground(true),
    handleShowTransfer: () => setTransferInBackground(false),
  }
}
