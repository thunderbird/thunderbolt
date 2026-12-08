/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { NotificationCard } from '@/components/ui/notification-card'
import { Progress } from '@/components/ui/progress'
import { missingFromExport } from '@/lib/start-archive-export'
import { dismissTransferJob, stopTransferJob, useTransferJob, type TransferJob } from '@/lib/transfer-job'
import { useTransferProgressLabel } from '@/hooks/use-transfer-progress-label'
import { Trans, useLingui } from '@lingui/react/macro'
import { Download, Info, TriangleAlert } from 'lucide-react'
import { createPortal } from 'react-dom'

type ExportChatNoticeProps = {
  /** Why a chat export couldn't start, already translated; null when there is none. */
  errorMessage: string | null
  onDismiss: () => void
}

type RunningJob = Extract<TransferJob, { status: 'running' }>

/**
 * A running chat export, with Cancel while it can still be cancelled. It has no dismiss button: closing the card
 * would hide the export without stopping it.
 */
const RunningNotice = ({ job }: { job: RunningJob }) => {
  const { label, percent } = useTransferProgressLabel(job.kind, job.progress)
  return (
    <NotificationCard
      open
      icon={<Download className="size-[var(--icon-size-default)] text-muted-foreground" />}
      message={label}
      details={<Progress value={percent} label={label} className="mt-2" />}
      actions={
        job.canStop && (
          <Button variant="outline" size="sm" onClick={stopTransferJob}>
            <Trans>Cancel</Trans>
          </Button>
        )
      }
    />
  )
}

/**
 * The sidebar's chat export: its progress with a Cancel button, the attachments it couldn't include, or why it
 * failed. Only chat exports show here; a full export or import shows in Settings. A failure stays until dismissed,
 * so the reason can be read.
 */
export const ExportChatNotice = ({ errorMessage, onDismiss }: ExportChatNoticeProps) => {
  const { t } = useLingui()
  const job = useTransferJob()
  const running = job.status === 'running' && job.kind === 'chat-export' ? job : null
  const failure = job.status === 'failed' && job.kind === 'chat-export' ? job.message : errorMessage
  const missingMessage =
    job.status === 'finished' && job.outcome.kind === 'chat-export'
      ? missingFromExport(job.outcome.result.missingFiles)
      : null
  const reason = failure ?? ''
  const failureMessage = t`Couldn't export the chat: ${reason}`
  const dismissFailure = () => {
    onDismiss()
    // Settings' own failure stays until the user reads it there.
    if (job.status === 'failed' && job.kind === 'chat-export') {
      dismissTransferJob()
    }
  }

  return createPortal(
    <>
      <div role="alert" aria-atomic="true" className="sr-only">
        {failure ? failureMessage : ''}
      </div>
      {running && <RunningNotice job={running} />}
      <NotificationCard
        open={!running && failure !== null}
        icon={<TriangleAlert className="size-[var(--icon-size-default)] text-destructive" />}
        message={failureMessage}
        onDismiss={dismissFailure}
      />
      <NotificationCard
        open={!running && failure === null && missingMessage !== null}
        icon={<Info className="size-[var(--icon-size-default)] text-muted-foreground" />}
        message={missingMessage ?? ''}
        onDismiss={dismissTransferJob}
      />
    </>,
    document.body,
  )
}
