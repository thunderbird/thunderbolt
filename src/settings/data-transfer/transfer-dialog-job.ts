/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { TransferJob } from '@/lib/transfer-job'

export type RunningJob = Extract<TransferJob, { status: 'running' }>

/**
 * The running job of `kind` once it has reached its dialog, or null. An import gets there when its file is
 * confirmed (while it's checked, Import Data shows "Checking file…"); an export when it starts writing, past the save
 * picker. The dialog, the Settings row and the buttons all decide from this, so they never disagree.
 */
export const runningInDialog = (job: TransferJob, kind: 'export' | 'import'): RunningJob | null => {
  if (job.status !== 'running' || job.kind !== kind) {
    return null
  }
  const reached = kind === 'import' ? job.preview !== undefined : job.progress.phase !== 'preparing'
  return reached ? job : null
}
