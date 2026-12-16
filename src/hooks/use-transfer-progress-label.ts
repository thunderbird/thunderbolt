/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useFormatters } from '@/i18n/use-formatters'
import { useLingui } from '@lingui/react/macro'
import type { TransferKind, TransferProgress } from '@/lib/transfer-job'

/** What a running export or import is doing, in words, and how far along it is in percent (null when unknown). */
export const useTransferProgressLabel = (
  kind: TransferKind,
  progress: TransferProgress,
): { label: string; percent: number | null } => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const { phase } = progress
  const done = formatters.number(progress.done)
  const total = formatters.number(progress.total)
  const isImport = kind === 'import'
  const percent =
    (phase === 'rows' || phase === 'files') && progress.total > 0 ? (progress.done / progress.total) * 100 : null
  if (phase === 'finishing') {
    return { label: t`Saving the file…`, percent: null }
  }
  if (phase === 'rows') {
    return {
      label: isImport
        ? t`Restoring chats and settings… ${done} of ${total}`
        : t`Saving chats and settings… ${done} of ${total}`,
      percent,
    }
  }
  if (phase === 'files') {
    return {
      label: isImport ? t`Restoring attachments… ${done} of ${total}` : t`Saving attachments… ${done} of ${total}`,
      percent,
    }
  }
  return { label: t`Preparing…`, percent }
}
