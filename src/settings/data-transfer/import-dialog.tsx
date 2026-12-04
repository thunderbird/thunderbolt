/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { importSummaryOf, type ImportPreview, type TransferJob } from '@/lib/transfer-job'
import { useLingui } from '@lingui/react/macro'
import { ImportConfirmStep } from './import-confirm-step'
import { ImportDoneStep } from './import-done-step'
import { importOutcomeOf, type ImportOutcome } from './import-outcome'
import { runningInDialog, type RunningJob } from './transfer-dialog-job'
import { TransferProgressStep } from './transfer-progress-step'
import { TransferSurface } from './transfer-surface'
import { useLastShown } from './use-last-shown'

type ImportDialogProps = {
  job: TransferJob
  /** True once the user sent the confirmed import to the background, which closes the dialog. */
  inBackground: boolean
  onConfirm: () => void
  onStop: () => void
  onRunInBackground: () => void
  /** Cancels a file waiting for confirmation, or clears a finished import. */
  onDismiss: () => void
  /** Where focus goes once the dialog has closed, since it has no trigger of its own to return to. */
  returnFocusTo: () => HTMLElement | null
}

type ImportStep =
  | { step: 'confirm'; preview: ImportPreview }
  | { step: 'progress'; job: RunningJob }
  | { step: 'done'; outcome: ImportOutcome }

/** The step the dialog shows for `job`, or null when it's closed. */
const importStepOf = (job: TransferJob, inBackground: boolean): ImportStep | null => {
  if (job.status === 'confirming') {
    return { step: 'confirm', preview: job.preview }
  }
  if (inBackground) {
    return null
  }
  const writing = runningInDialog(job, 'import')
  if (writing) {
    return { step: 'progress', job: writing }
  }
  const outcome = importOutcomeOf(job)
  return outcome && { step: 'done', outcome }
}

/**
 * The import, from confirmation to result, in one dialog. Its step and whether it's open come from the job: a file
 * waiting for confirmation, a confirmed import writing (unless sent to the background), and a confirmed import that
 * finished, stopped or failed (until Done). While a file is checked, Import Data shows it instead.
 */
export const ImportDialog = ({
  job,
  inBackground,
  onConfirm,
  onStop,
  onRunInBackground,
  onDismiss,
  returnFocusTo,
}: ImportDialogProps) => {
  const { t } = useLingui()
  const current = importStepOf(job, inBackground)
  const shown = useLastShown(current)

  // Closing a running import only sends it to the background; closing any other step ends it.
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

  const progressTitle =
    shown?.step === 'progress' && shown.job.preview && importSummaryOf(shown.job.preview).chat
      ? t`Importing the chat`
      : t`Importing your backup`

  return (
    <TransferSurface open={current !== null} onOpenChange={handleOpenChange} returnFocusTo={returnFocusTo}>
      {shown?.step === 'confirm' && <ImportConfirmStep preview={shown.preview} onConfirm={onConfirm} />}
      {shown?.step === 'progress' && (
        <TransferProgressStep
          job={shown.job}
          title={progressTitle}
          onStop={onStop}
          onRunInBackground={onRunInBackground}
        />
      )}
      {shown?.step === 'done' && <ImportDoneStep outcome={shown.outcome} onDone={onDismiss} />}
    </TransferSurface>
  )
}
