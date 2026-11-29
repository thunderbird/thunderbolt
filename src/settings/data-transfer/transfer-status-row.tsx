/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { GradientCircleCheck } from '@/components/ui/gradient-circle-check'
import { GradientTriangleAlert } from '@/components/ui/gradient-triangle-alert'
import { Progress } from '@/components/ui/progress'
import { useTransferProgressLabel } from '@/hooks/use-transfer-progress-label'
import type { TransferJob } from '@/lib/transfer-job'
import { Trans, useLingui } from '@lingui/react/macro'
import { exportNeedsAttention, exportOutcomeOf } from './export-outcome'
import { importNeedsAttention, importOutcomeOf } from './import-outcome'
import { runningInDialog, type RunningJob } from './transfer-dialog-job'

type TransferStatusRowProps = {
  /** The kind of job this row is for: Settings shows one under Export and one under Import. */
  kind: 'export' | 'import'
  job: TransferJob
  inBackground: boolean
  /** Reopens the job's dialog at its current step. */
  onShow: () => void
}

/** The header line every transfer row shares: what it says, and one small action. */
const headerClass = 'flex min-h-[var(--touch-height-sm)] items-center justify-between gap-2'

/** A transfer running in the background: one short status line with Show, and the bar. */
const RunningRow = ({ job, onShow }: { job: RunningJob; onShow: () => void }) => {
  const { label, percent } = useTransferProgressLabel(job.kind, job.progress)
  return (
    // No live region: the line changes with every batch. The result row below announces the end.
    <div className="flex flex-col gap-1.5">
      <div className={headerClass}>
        <p className="min-w-0 truncate text-sm text-muted-foreground">{label}</p>
        <Button variant="ghost" size="sm" onClick={onShow}>
          <Trans>Show</Trans>
        </Button>
      </div>
      <Progress value={percent} label={label} />
    </div>
  )
}

/** How the job ended, in one line, and whether it needs attention; null while there's no result. */
const resultOf = (kind: 'export' | 'import', job: TransferJob) => {
  if (kind === 'import') {
    const outcome = importOutcomeOf(job)
    return outcome && { state: outcome.state, needsAttention: importNeedsAttention(outcome) }
  }
  const outcome = exportOutcomeOf(job)
  return outcome && { state: outcome.state, needsAttention: exportNeedsAttention(outcome) }
}

/**
 * A Settings export or import as its section shows it while the dialog is closed: running in the background (with
 * Show), or its result in one line (with View details). Nothing while the dialog is open.
 */
export const TransferStatusRow = ({ kind, job, inBackground, onShow }: TransferStatusRowProps) => {
  const { t } = useLingui()
  if (!inBackground) {
    return null
  }
  const running = runningInDialog(job, kind)
  if (running) {
    return <RunningRow job={running} onShow={onShow} />
  }
  const result = resultOf(kind, job)
  if (!result) {
    return null
  }
  const summary = (() => {
    if (kind === 'export') {
      return result.state === 'failed'
        ? t`Export failed.`
        : result.state === 'stopped'
          ? t`Export stopped.`
          : t`Export saved.`
    }
    return result.state === 'failed'
      ? t`Import failed.`
      : result.state === 'stopped'
        ? t`Import stopped.`
        : t`Import finished.`
  })()
  return (
    <div id={`${kind}-data-result`} className={headerClass} role="status">
      <div className="flex min-w-0 items-center gap-2">
        {result.needsAttention ? (
          <GradientTriangleAlert className="size-[var(--icon-size-default)] shrink-0" />
        ) : (
          <GradientCircleCheck className="size-[var(--icon-size-default)] shrink-0" />
        )}
        <p className="truncate text-sm text-muted-foreground">{summary}</p>
      </div>
      <Button variant="ghost" size="sm" onClick={onShow}>
        <Trans>View details</Trans>
      </Button>
    </div>
  )
}
