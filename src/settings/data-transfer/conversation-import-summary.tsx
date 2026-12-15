/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useFormatters } from '@/i18n/use-formatters'
import type { ConversationImportInfo } from '@/lib/conversation-import/read-files'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { useId } from 'react'
import { TransferCountList } from './transfer-count-list'

/**
 * What a provider export will add, as counts, then what it leaves out, one line per reason. A reason that left nothing
 * out isn't listed, and the list is gone when nothing was left out. The images and documents row only appears when
 * the export brings some.
 */
export const ConversationImportSummary = ({ stats, files }: ConversationImportInfo) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const headingId = useId()
  const emptyConversations = stats.inputConversations - stats.importedConversations
  const notImported = [
    stats.omittedMessages > 0 &&
      plural(stats.omittedMessages, {
        one: '# tool, system or empty message',
        other: '# tool, system or empty messages',
      }),
    emptyConversations > 0 &&
      plural(emptyConversations, {
        one: '# conversation with nothing to import',
        other: '# conversations with nothing to import',
      }),
    stats.unselectedNodes > 0 &&
      plural(stats.unselectedNodes, {
        one: '# message from an edited or regenerated version',
        other: '# messages from edited or regenerated versions',
      }),
    files.omitted > 0 &&
      plural(files.omitted, {
        one: "# image or file that isn't in the export or can't be stored",
        other: "# images or files that aren't in the export or can't be stored",
      }),
    stats.omittedContentParts > 0 &&
      plural(stats.omittedContentParts, {
        one: '# voice recording or other unsupported part',
        other: '# voice recordings or other unsupported parts',
      }),
  ].filter((line): line is string => typeof line === 'string')

  return (
    <>
      <TransferCountList
        counts={[
          { label: t`Chats`, value: formatters.number(stats.importedConversations) },
          { label: t`Messages`, value: formatters.number(stats.importedMessages) },
          ...(files.imported > 0
            ? [
                {
                  label: t`Images and documents`,
                  value: t`${formatters.number(files.imported)} (${formatters.fileSize(files.bytes)})`,
                },
              ]
            : []),
        ]}
      />
      {notImported.length > 0 && (
        <section aria-labelledby={headingId} className="flex flex-col gap-1 text-left text-sm">
          <h3 id={headingId} className="font-medium">
            <Trans>Not imported</Trans>
          </h3>
          <ul className="list-disc space-y-0.5 ps-5 text-muted-foreground">
            {notImported.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
