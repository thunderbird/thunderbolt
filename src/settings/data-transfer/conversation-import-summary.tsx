/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useFormatters } from '@/i18n/use-formatters'
import type { ConversationImportInfo } from '@/lib/conversation-import/read-files'
import { plural } from '@lingui/core/macro'
import { Trans } from '@lingui/react/macro'

/** Provider-neutral import counts and omissions, before any chats are written. */
export const ConversationImportSummary = ({ source, stats, files }: ConversationImportInfo) => {
  const formatters = useFormatters()
  const size = formatters.fileSize(files.bytes)
  return (
    <>
      <Trans>Import from {source}.</Trans>{' '}
      {plural(stats.importedConversations, {
        one: 'This export contains # readable conversation.',
        other: 'This export contains # readable conversations.',
      })}{' '}
      {plural(stats.importedMessages, { one: '# message will be imported.', other: '# messages will be imported.' })}{' '}
      {files.imported > 0 &&
        plural(files.imported, {
          one: `# image or document will be imported (${size}).`,
          other: `# images and documents will be imported (${size}).`,
        })}{' '}
      <Trans>
        Only the selected conversation branch is imported, with its user and assistant text, images and documents. Voice
        recordings, tool calls, and hidden messages are omitted. Each import creates new copies.
      </Trans>{' '}
      {plural(stats.inputConversations - stats.importedConversations, {
        one: '# empty conversation skipped.',
        other: '# empty conversations skipped.',
      })}{' '}
      {plural(stats.omittedMessages, {
        one: '# unsupported or empty message skipped.',
        other: '# unsupported or empty messages skipped.',
      })}{' '}
      {plural(stats.omittedContentParts, {
        one: '# unsupported content part skipped, such as a voice recording.',
        other: '# unsupported content parts skipped, such as voice recordings.',
      })}{' '}
      {files.omitted > 0 &&
        plural(files.omitted, {
          one: "# attached file isn't in the selected files, or isn't a supported type, so it's skipped.",
          other: "# attached files aren't in the selected files, or aren't a supported type, so they're skipped.",
        })}{' '}
      {plural(stats.unselectedNodes, {
        one: '# message entry from other branches skipped.',
        other: '# message entries from other branches skipped.',
      })}
    </>
  )
}
