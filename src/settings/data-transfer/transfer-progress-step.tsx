/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useTransferProgressLabel } from '@/hooks/use-transfer-progress-label'
import { Trans } from '@lingui/react/macro'
import type { RunningJob } from './transfer-dialog-job'
import { initialFocusProps, TransferStepLayout } from './transfer-surface'

type TransferProgressStepProps = {
  job: RunningJob
  title: string
  onStop: () => void
  onRunInBackground: () => void
}

/**
 * A transfer dialog while the export or import runs, shared by both: the bar, one status line, Stop while it can
 * still stop, and Run in background.
 */
export const TransferProgressStep = ({ job, title, onStop, onRunInBackground }: TransferProgressStepProps) => {
  const { label, percent } = useTransferProgressLabel(job.kind, job.progress)

  return (
    <TransferStepLayout
      title={title}
      description={label}
      footer={
        <>
          {job.canStop && (
            <Button variant="outline" onClick={onStop} disabled={job.stopping}>
              {job.stopping ? <Trans>Stopping…</Trans> : <Trans>Stop</Trans>}
            </Button>
          )}
          {/* Focus lands here when the step opens, and when it replaces the confirm step. */}
          <Button onClick={onRunInBackground} autoFocus {...initialFocusProps}>
            <Trans>Run in background</Trans>
          </Button>
        </>
      }
    >
      <Progress value={percent} label={label} />
    </TransferStepLayout>
  )
}
