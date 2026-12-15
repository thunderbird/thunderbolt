/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAuth, useDatabase } from '@/contexts'
import { importConversations } from '@/lib/conversation-import/write-files'
import { importUserData, summarizeExportEnvelope } from '@/dal'
import { exportArchive } from '@/dal/archive-export'
import { importArchive, inspectArchive } from '@/dal/archive-import'
import { i18n } from '@/i18n'
import { useFormatters } from '@/i18n/use-formatters'
import { getDeviceId } from '@/lib/auth-token'
import { useAppName } from '@/lib/branding-selectors'
import { exportFilenameFor } from '@/lib/export-download'
import { readImportSelection } from '@/lib/conversation-import/read-files'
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
  stopTransferJob,
  useTransferJob,
  type ImportPreview,
  type TransferJob,
} from '@/lib/transfer-job'
import { msg } from '@lingui/core/macro'
import { useReducer, useRef, type ChangeEvent } from 'react'
import { runningInDialog } from './transfer-dialog-job'
import { describeImportError, NotAnExportError } from './transfer-messages'

/**
 * Whether the last attempt was refused because another job was running (the message follows that job), and which
 * running job's dialog the user closed. The job keeps running; the section's Show progress button, or opening
 * Settings again, shows its dialog.
 */
type LocalState = {
  exportRefused: boolean
  importRefused: boolean
  closedKind: 'export' | 'import' | null
  /** The options step before an export is open. */
  isExportOptionsOpen: boolean
}

/** What happened, for the feedback Settings keeps itself. Jobs keep their own. */
type LocalEvent =
  | { type: 'EXPORT_OPTIONS_OPENED' }
  | { type: 'EXPORT_OPTIONS_CLOSED' }
  | { type: 'EXPORT_REQUESTED' }
  | { type: 'EXPORT_REFUSED' }
  | { type: 'IMPORT_REQUESTED' }
  | { type: 'IMPORT_REFUSED' }
  | { type: 'IMPORT_CONFIRMED' }
  | { type: 'DIALOG_CLOSED'; kind: 'export' | 'import' }
  | { type: 'DIALOG_SHOWN' }

const localReducer = (state: LocalState, event: LocalEvent): LocalState => {
  switch (event.type) {
    case 'EXPORT_OPTIONS_OPENED':
      return { ...state, isExportOptionsOpen: true }
    case 'EXPORT_OPTIONS_CLOSED':
      return { ...state, isExportOptionsOpen: false }
    case 'EXPORT_REQUESTED':
      return { ...state, isExportOptionsOpen: false, exportRefused: false, closedKind: null }
    case 'EXPORT_REFUSED':
      return { ...state, exportRefused: true }
    case 'IMPORT_REQUESTED':
      return { ...state, importRefused: false, closedKind: null }
    case 'IMPORT_REFUSED':
      return { ...state, importRefused: true }
    case 'IMPORT_CONFIRMED':
      return { ...state, closedKind: null }
    case 'DIALOG_CLOSED':
      return { ...state, closedKind: event.kind }
    case 'DIALOG_SHOWN':
      return { ...state, closedKind: null }
  }
}

const exportFailed = msg`Failed to export data.`

const initialLocalState: LocalState = {
  exportRefused: false,
  importRefused: false,
  closedKind: null,
  isExportOptionsOpen: false,
}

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
  const transferJob = useTransferJob()
  const job = settingsJob(transferJob)
  const [local, dispatch] = useReducer(localReducer, initialLocalState)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const accountIdentity = { id: session?.user?.id ?? null, email: session?.user?.email ?? null }
  const attributedTo = { id: session?.user?.id ?? '', email: session?.user?.email ?? null }
  const importingUser = () => ({ ...accountIdentity, deviceId: getDeviceId() })
  const describeImport = (error: unknown) => describeImportError(error, appName, formatters)

  /** Runs synchronously up to the save picker, which needs the click's activation. */
  const handleExport = (includeFiles: boolean) => {
    dispatch({ type: 'EXPORT_REQUESTED' })
    const refused = startArchiveExport({
      kind: 'export',
      filename: exportFilenameFor(new Date()),
      deps,
      fallback: exportFailed,
      run: async (sink, { report, signal }) => {
        const result = await exportArchive(db, { kind: 'full' }, attributedTo, sink, report, signal, { includeFiles })
        trackEvent('settings_data_export')
        return result
      },
    })
    if (refused) {
      dispatch({ type: 'EXPORT_REFUSED' })
    }
  }

  const handleImportClick = () => {
    dispatch({ type: 'IMPORT_REQUESTED' })
    if (job.status === 'finished' || job.status === 'failed') {
      dismissTransferJob()
    }
    fileInputRef.current?.click()
  }

  const handleFileSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    // Reset the input value so re-picking the same file fires `change` again.
    event.target.value = ''
    if (!files.length) {
      return
    }
    dispatch({ type: 'IMPORT_REQUESTED' })
    const started = startTransferJob(
      'import',
      async (): Promise<ImportPreview> => {
        // A staged export would count against the space the import needs.
        await clearStagedExports().catch((error: unknown) => console.warn('Could not clear staged exports:', error))
        const picked = await readImportSelection(files)
        if (picked.source === 'archive') {
          return { source: 'archive', archive: await inspectArchive(picked.file, importingUser()) }
        }
        if (picked.source === 'conversations') {
          return picked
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
      dispatch({ type: 'IMPORT_REFUSED' })
    }
  }

  const handleConfirmImport = () => {
    dispatch({ type: 'IMPORT_CONFIRMED' })
    confirmTransferJob(async (preview, { report }) => {
      const result =
        preview.source === 'archive'
          ? await importArchive(db, preview.archive, importingUser(), { report })
          : preview.source === 'conversations'
            ? await importConversations(db, preview, importingUser(), report)
            : await importUserData(db, preview.payload, importingUser())
      trackEvent('settings_data_import')
      return { kind: 'import', result, preview }
    }, describeImport)
  }

  const exportRunning = job.status === 'running' && job.kind === 'export'
  const importRunning = job.status === 'running' && job.kind === 'import'
  const failed = job.status === 'failed' ? job : null
  const busyMessage =
    transferJob.status === 'running' || transferJob.status === 'confirming' ? i18n._(transferBusyMessage) : null

  return {
    job,
    fileInputRef,
    isExporting: exportRunning,
    isImporting: importRunning,
    /** True while a picked file is checked, before the confirm dialog opens. */
    isCheckingFile: importRunning && !runningInDialog(job, 'import'),
    // An export's own failure shows in its dialog; only a refusal to start shows here.
    exportError: local.exportRefused ? busyMessage : null,
    // A failure while the file was checked shows here; one after it was confirmed shows in the import dialog.
    importError:
      (local.importRefused ? busyMessage : null) ??
      (failed?.kind === 'import' && !failed.preview ? failed.message : null),
    closedKind: local.closedKind,
    /** A running job whose dialog was closed: the section offers a way back to its Stop button. */
    isExportHidden: exportRunning && local.closedKind === 'export',
    isImportHidden: importRunning && local.closedKind === 'import',
    handleShowDialog: () => dispatch({ type: 'DIALOG_SHOWN' }),
    isExportOptionsOpen: local.isExportOptionsOpen,
    handleOpenExportOptions: () => dispatch({ type: 'EXPORT_OPTIONS_OPENED' }),
    handleCloseExportOptions: () => dispatch({ type: 'EXPORT_OPTIONS_CLOSED' }),
    handleExport,
    handleImportClick,
    handleFileSelected,
    handleConfirmImport,
    handleStop: stopTransferJob,
    /** Cancels a file waiting for confirmation, or clears a finished transfer once its result has been read. */
    handleDismissTransfer: dismissTransferJob,
    handleCloseDialog: (kind: 'export' | 'import') => dispatch({ type: 'DIALOG_CLOSED', kind }),
  }
}
