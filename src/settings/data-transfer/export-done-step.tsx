/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { exportNeedsAttention, type ExportOutcome } from './export-outcome'
import type { TransferCount } from './transfer-count-list'
import { TransferDoneLayout } from './transfer-done-layout'

type ExportDoneStepProps = {
  outcome: ExportOutcome
  onDone: () => void
}

/** The export dialog's last step: the file's name, and only the exceptions as a sentence. */
export const ExportDoneStep = ({ outcome, onDone }: ExportDoneStepProps) => {
  const { t } = useLingui()

  const headline = outcome.state === 'failed' ? t`Export failed` : t`Export saved`

  const exception = (() => {
    if (outcome.state === 'failed') {
      return outcome.error
    }
    const missing = outcome.result.missingFiles
    const notes = [
      missing > 0 &&
        plural(missing, {
          one: "# attachment wasn't on this device, so it isn't in the file.",
          other: "# attachments weren't on this device, so they aren't in the file.",
        }),
      outcome.result.isInMemory && t`This browser couldn't stage the file, so it was built in memory.`,
    ].filter(Boolean)
    return notes.length > 0 ? notes.join(' ') : null
  })()

  const counts: TransferCount[] = (() => {
    if (outcome.state !== 'done') {
      return []
    }
    return [{ label: t`File`, value: outcome.result.name }]
  })()

  return (
    <TransferDoneLayout
      needsAttention={exportNeedsAttention(outcome)}
      headline={headline}
      exception={exception}
      counts={counts}
      onDone={onDone}
    />
  )
}
