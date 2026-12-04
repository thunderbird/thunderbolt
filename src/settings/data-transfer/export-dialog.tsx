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
  /** True once the user sent the export to the background, which closes the dialog. */
  inBackground: boolean
  onStop: () => void
  onRunInBackground: () => void
  /** Clears a finished export once its result has been read. */
  onDismiss: () => void
  /** Where focus goes once the dialog has closed, since it has no trigger of its own to return to. */
  returnFocusTo: () => HTMLElement | null
}

type ExportStep = { step: 'progress'; job: RunningJob } | { step: 'done'; outcome: ExportOutcome }

/** The step the dialog shows for `job`, or null when it's closed. */
const exportStepOf = (job: TransferJob, inBackground: boolean): ExportStep | null => {
  if (inBackground) {
    return null
  }
  const writing = runningInDialog(job, 'export')
  if (writing) {
    return { step: 'progress', job: writing }
  }
  const outcome = exportOutcomeOf(job)
  return outcome && { step: 'done', outcome }
}

/**
 * A Settings export in one dialog: its progress (unless sent to the background), then its result until Done. It
 * opens only once the export writes, so the save picker opens straight from the click, and a dismissed picker opens
 * nothing.
 */
export const ExportDialog = ({
  job,
  inBackground,
  onStop,
  onRunInBackground,
  onDismiss,
  returnFocusTo,
}: ExportDialogProps) => {
  const { t } = useLingui()
  const current = exportStepOf(job, inBackground)
  const shown = useLastShown(current)

  // Closing a running export only sends it to the background; closing its result clears it.
  const handleOpenChange = (open: boolean) => {
    if (open) {
      return
    }
    if (current?.step === 'progress') {
      onRunInBackground()
    } else {
      onDismiss()
    }
  }

  return (
    <TransferSurface open={current !== null} onOpenChange={handleOpenChange} returnFocusTo={returnFocusTo}>
      {shown?.step === 'progress' && (
        <TransferProgressStep
          job={shown.job}
          title={t`Exporting your data`}
          onStop={onStop}
          onRunInBackground={onRunInBackground}
        />
      )}
      {shown?.step === 'done' && <ExportDoneStep outcome={shown.outcome} onDone={onDismiss} />}
    </TransferSurface>
  )
}
