/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { TransferJob } from '@/lib/transfer-job'
import { useLingui } from '@lingui/react/macro'
import { ExportDoneStep } from './export-done-step'
import { exportOutcomeOf, type ExportOutcome } from './export-outcome'
import { runningInDialog, type RunningJob } from './transfer-dialog-job'
import { TransferProgressStep } from './transfer-progress-step'
import { TransferSurface } from './transfer-surface'
import { useLastShown } from './use-last-shown'

type ExportDialogProps = {
  job: TransferJob
  /** True once the user closed the dialog of the running export, which keeps running. */
  isClosed: boolean
  onStop: () => void
  onClose: () => void
  /** Clears a finished export once its result has been read. */
  onDismiss: () => void
  /** Where focus goes once the dialog has closed, since it has no trigger of its own to return to. */
  returnFocusTo: () => HTMLElement | null
}

type ExportStep = { step: 'progress'; job: RunningJob } | { step: 'done'; outcome: ExportOutcome }

/** The step the dialog shows for `job`, or null when it's closed. */
const exportStepOf = (job: TransferJob, isClosed: boolean): ExportStep | null => {
  const writing = runningInDialog(job, 'export')
  if (writing) {
    return isClosed ? null : { step: 'progress', job: writing }
  }
  const outcome = exportOutcomeOf(job)
  return outcome && { step: 'done', outcome }
}

/**
 * A Settings export in one dialog: its progress (unless closed), then its result until Done. It
 * opens only once the export writes, so the save picker opens straight from the click, and a dismissed picker opens
 * nothing.
 */
export const ExportDialog = ({ job, isClosed, onStop, onClose, onDismiss, returnFocusTo }: ExportDialogProps) => {
  const { t } = useLingui()
  const current = exportStepOf(job, isClosed)
  const shown = useLastShown(current)

  // Closing a running export leaves it running; closing its result clears it.
  const handleOpenChange = (open: boolean) => {
    if (open) {
      return
    }
    if (current?.step === 'progress') {
      onClose()
    } else {
      onDismiss()
    }
  }

  return (
    <TransferSurface open={current !== null} onOpenChange={handleOpenChange} returnFocusTo={returnFocusTo}>
      {shown?.step === 'progress' && (
        <TransferProgressStep job={shown.job} title={t`Exporting your data`} onStop={onStop} />
      )}
      {shown?.step === 'done' && <ExportDoneStep outcome={shown.outcome} onDone={onDismiss} />}
    </TransferSurface>
  )
}
