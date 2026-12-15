/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@/i18n'
import { useFormatters } from '@/i18n/use-formatters'
import { chatTitleLabel } from '@/lib/title-generator'
import { plural } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { importNeedsAttention, type ImportOutcome } from './import-outcome'
import type { TransferCount } from './transfer-count-list'
import { TransferDoneLayout } from './transfer-done-layout'

type ImportDoneStepProps = {
  outcome: ImportOutcome
  onDone: () => void
}

/** The import dialog's last step: what the import wrote, as numbers, and only the exceptions as a sentence. */
export const ImportDoneStep = ({ outcome, onDone }: ImportDoneStepProps) => {
  const { t } = useLingui()
  const { state, chat, files } = outcome
  const pendingChatTitle = chat ? chatTitleLabel(i18n, chat.title) : ''

  const headline = (() => {
    if (state === 'failed') {
      return t`Import failed`
    }
    if (outcome.conversationSource) {
      return t`Conversations imported`
    }
    if (!chat) {
      return t`Backup imported`
    }
    return chat.isCopy
      ? t`Imported a copy of the chat “${pendingChatTitle}”.`
      : t`Imported the chat “${pendingChatTitle}”.`
  })()

  const exception = (() => {
    if (state === 'failed') {
      return outcome.error
    }
    const missing = files?.missing ?? 0
    const { skippedSecrets, memoryOverLimit } = outcome
    const sentences = [
      missing > 0 &&
        outcome.attachmentsExcluded &&
        (chat ? t`This chat was exported without attachments.` : t`This backup was made without attachments.`),
      missing > 0 &&
        outcome.conversationSource !== undefined &&
        plural(missing, {
          one: "# file couldn't be read from the export, so it wasn't imported.",
          other: "# files couldn't be read from the export, so they weren't imported.",
        }),
      missing > 0 &&
        !outcome.attachmentsExcluded &&
        outcome.conversationSource === undefined &&
        plural(missing, {
          one: "# file wasn't in the backup, so it won't open.",
          other: "# files weren't in the backup, so they won't open.",
        }),
      skippedSecrets > 0 &&
        plural(skippedSecrets, {
          one: "# saved key didn't match its connection and wasn't imported.",
          other: "# saved keys didn't match their connections and weren't imported.",
        }),
      memoryOverLimit && t`Memory is over the limit. You can shorten it in Settings → Memory.`,
    ].filter((sentence): sentence is string => typeof sentence === 'string')
    return sentences.length > 0 ? sentences.join(' ') : null
  })()

  const formatters = useFormatters()
  const counts: TransferCount[] =
    state === 'failed'
      ? []
      : [
          ...(chat ? [] : [{ label: t`Chats`, value: formatters.number(outcome.chats) }]),
          { label: t`Messages`, value: formatters.number(outcome.messages) },
          ...(files
            ? [
                {
                  label: outcome.conversationSource ? t`Files imported` : t`Files restored`,
                  value: formatters.number(files.restored),
                },
              ]
            : []),
        ]

  return (
    <TransferDoneLayout
      needsAttention={importNeedsAttention(outcome)}
      headline={headline}
      exception={exception}
      counts={counts}
      headlineTestId="import-data-success"
      onDone={onDone}
    />
  )
}
