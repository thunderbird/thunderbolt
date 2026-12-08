/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useTransferProgressLabel } from '@/hooks/use-transfer-progress-label'
import { Trans } from '@lingui/react/macro'
import type { RunningJob } from './transfer-dialog-job'
import { TransferCancelButton, TransferStepLayout } from './transfer-surface'

type TransferProgressStepProps = {
  job: RunningJob
  title: string
  /** Cancels an export; an import can't be stopped. */
  onStop?: () => void
}

/**
 * A transfer dialog while the export or import runs, shared by both: the bar, one status line, Stop while an export
 * can still be cancelled, and Close, which leaves the job running.
 */
export const TransferProgressStep = ({ job, title, onStop }: TransferProgressStepProps) => {
  const { label, percent } = useTransferProgressLabel(job.kind, job.progress)

  return (
    <TransferStepLayout
      title={title}
      description={label}
      footer={
        <>
          {job.canStop && (
            <Button variant="outline" onClick={onStop}>
              <Trans>Stop</Trans>
            </Button>
          )}
          <TransferCancelButton>
            <Trans>Close</Trans>
          </TransferCancelButton>
        </>
      }
    >
      <Progress value={percent} label={label} />
    </TransferStepLayout>
  )
}
