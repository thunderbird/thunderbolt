/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ConversationImportInfo } from '@/lib/conversation-import/read-files'
import { plural } from '@lingui/core/macro'
import { Trans } from '@lingui/react/macro'

/** Provider-neutral import counts and omissions, before any chats are written. */
export const ConversationImportSummary = ({ source, stats }: ConversationImportInfo) => (
  <>
    <Trans>Import from {source}.</Trans>{' '}
    {plural(stats.importedConversations, {
      one: 'This export contains # readable conversation.',
      other: 'This export contains # readable conversations.',
    })}{' '}
    {plural(stats.importedMessages, { one: '# message will be imported.', other: '# messages will be imported.' })}{' '}
    <Trans>
      Only the selected conversation branch and readable user and assistant text are imported. Attachments, tool calls,
      and hidden messages are omitted. Each import creates new copies.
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
      one: '# attachment or unsupported content part skipped.',
      other: '# attachments or unsupported content parts skipped.',
    })}{' '}
    {plural(stats.unselectedNodes, {
      one: '# message entry from other branches skipped.',
      other: '# message entries from other branches skipped.',
    })}
  </>
)
