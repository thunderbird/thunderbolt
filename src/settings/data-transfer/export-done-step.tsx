/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useFormatters } from '@/i18n/use-formatters'
import { plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { exportNeedsAttention, type ExportOutcome } from './export-outcome'
import { TransferDoneLayout, type TransferCount } from './transfer-done-layout'

type ExportDoneStepProps = {
  outcome: ExportOutcome
  onDone: () => void
}

/** The export dialog's last step: what the file holds, as numbers, and only the exceptions as a sentence. */
export const ExportDoneStep = ({ outcome, onDone }: ExportDoneStepProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()

  const headline =
    outcome.state === 'failed' ? t`Export failed` : outcome.state === 'stopped' ? t`Export stopped` : t`Export saved`

  const exception = (() => {
    if (outcome.state === 'failed') {
      return outcome.error
    }
    if (outcome.state === 'stopped') {
      return t`The unfinished file was discarded.`
    }
    const missing = outcome.result.missingFiles
    return missing > 0
      ? plural(missing, {
          one: "# attachment wasn't on this device, so it isn't in the file.",
          other: "# attachments weren't on this device, so they aren't in the file.",
        })
      : null
  })()

  const counts: TransferCount[] = (() => {
    if (outcome.state !== 'done') {
      return []
    }
    const { name, files, stats } = outcome.result
    return [
      { label: t`Chats`, value: formatters.number(stats.chats) },
      { label: t`Messages`, value: formatters.number(stats.messages) },
      { label: t`Files`, value: formatters.number(files) },
      { label: t`File`, value: name },
      { label: t`Size`, value: formatters.fileSize(stats.bytes) },
    ]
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
