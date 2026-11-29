/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveExportResult } from '@/dal/archive-export'
import type { TransferJob } from '@/lib/transfer-job'

/** How a Settings export ended, as its dialog's last step and the Settings row show it. */
export type ExportOutcome =
  | { state: 'done'; result: ArchiveExportResult }
  | { state: 'stopped' }
  /** `error` is already translated. */
  | { state: 'failed'; error: string }

/** The outcome of a Settings export that finished, stopped or failed; null for any other job. */
export const exportOutcomeOf = (job: TransferJob): ExportOutcome | null => {
  if (job.status === 'finished' && job.outcome.kind === 'export') {
    return { state: 'done', result: job.outcome.result }
  }
  if (job.status === 'stopped' && job.kind === 'export') {
    return { state: 'stopped' }
  }
  if (job.status === 'failed' && job.kind === 'export') {
    return { state: 'failed', error: job.message }
  }
  return null
}

/** Whether the outcome needs the user's attention: it stopped, failed, or left attachments out. */
export const exportNeedsAttention = (outcome: ExportOutcome): boolean =>
  outcome.state !== 'done' || outcome.result.missingFiles > 0
