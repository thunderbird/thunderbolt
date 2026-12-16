/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { hasSensitiveRows } from '@/dal/sensitive-summary'
import { i18n } from '@/i18n'
import { useFormatters } from '@/i18n/use-formatters'
import { chatTitleLabel } from '@/lib/title-generator'
import { isMadeWithoutAttachments } from '@/dal/archive-format'
import { importSummaryOf, type ImportPreview } from '@/lib/transfer-job'
import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { ConversationImportSummary } from './conversation-import-summary'
import { SensitiveList } from './sensitive-list'
import { TransferCancelButton, TransferStepLayout } from './transfer-surface'

type ImportConfirmStepProps = {
  /** The checked file waiting for confirmation. */
  preview: ImportPreview
  onConfirm: () => void
}

/** The first step of the import dialog: asks before an import writes anything, saying what the file really holds. */
export const ImportConfirmStep = ({ preview, onConfirm }: ImportConfirmStepProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const conversations = preview.source === 'conversations' ? preview.conversations : undefined
  // Bound so the title's catalog placeholder is named rather than positional.
  const conversationSource = conversations?.source ?? ''
  const archive = preview.source === 'archive' ? preview.archive : null
  const summary = importSummaryOf(preview)
  const pendingChat = summary.chat
  const pendingChatTitle = pendingChat ? chatTitleLabel(i18n, pendingChat.title) : ''
  const isAccountMismatch = summary.accountMismatch
  // Bound so the catalog placeholders are named rather than positional.
  const importSourceEmail = summary.sourceEmail ?? ''
  const importExportedAt = summary.exportedAtLabel ?? ''
  const files = archive?.files ?? null
  const withoutAttachments = archive !== null && isMadeWithoutAttachments(archive.manifest)
  const size = formatters.fileSize(files?.bytes ?? 0)

  /**
   * One whole sentence per provenance combination rather than appending optional
   * clauses: a translator needs to place "exported by X" and "on Y" in their own
   * grammar, and each combination needs its own plural forms for the row count.
   * ICU's `#` formats the count for the active locale, so it doesn't go through
   * `useFormatters` on the way in.
   */
  const importSummary = (rows: number): string => {
    if (importSourceEmail && importExportedAt) {
      return plural(rows, {
        one: `This file contains # row exported by ${importSourceEmail} on ${importExportedAt}.`,
        other: `This file contains # rows exported by ${importSourceEmail} on ${importExportedAt}.`,
      })
    }
    if (importSourceEmail) {
      return plural(rows, {
        one: `This file contains # row exported by ${importSourceEmail}.`,
        other: `This file contains # rows exported by ${importSourceEmail}.`,
      })
    }
    if (importExportedAt) {
      return plural(rows, {
        one: `This file contains # row on ${importExportedAt}.`,
        other: `This file contains # rows on ${importExportedAt}.`,
      })
    }
    return plural(rows, {
      one: 'This file contains # row.',
      other: 'This file contains # rows.',
    })
  }

  return (
    <TransferStepLayout
      title={
        conversations
          ? plural(conversations.stats.importedConversations, {
              one: `Import # conversation from ${conversationSource}?`,
              other: `Import # conversations from ${conversationSource}?`,
            })
          : pendingChat
            ? t`Import this chat?`
            : t`Import this backup?`
      }
      description={
        <>
          {conversations && (
            <Trans>They're added as new chats. Importing the same export again adds them a second time.</Trans>
          )}
          {pendingChat && (
            <>
              {plural(pendingChat.messageCount, {
                one: `This file contains the chat “${pendingChatTitle}” with # message.`,
                other: `This file contains the chat “${pendingChatTitle}” with # messages.`,
              })}{' '}
              {/* Signed out, a chat is always a copy, so the update sentence can mention sync. */}
              {pendingChat.isCopy ? (
                <Trans>Importing it adds a copy of this chat.</Trans>
              ) : (
                <Trans>
                  If this chat is already here, it's updated with the file's version and synced to your other devices.
                </Trans>
              )}
            </>
          )}
          {!pendingChat && !conversations && (
            <>
              {importSummary(summary.totalRows)}{' '}
              <Trans>
                Rows that share an ID with existing data will be overwritten with the file's version and synced to your
                other devices. This can't be undone.
              </Trans>
            </>
          )}
        </>
      }
      footer={
        <>
          <TransferCancelButton>
            <Trans>Cancel</Trans>
          </TransferCancelButton>
          {/* A plain button, not AlertDialogAction: the dialog stays open and moves on to the import's progress. */}
          <Button onClick={onConfirm} variant={pendingChat || conversations ? 'default' : 'destructive'}>
            {t`Import`}
          </Button>
        </>
      }
    >
      {conversations && <ConversationImportSummary {...conversations} />}
      <div className="flex flex-col gap-2">
        {files && (files.toRestore > 0 || files.alreadyPresent > 0 || files.missing > 0) && (
          <p className="text-sm text-muted-foreground">
            {[
              files.toRestore > 0 &&
                plural(files.toRestore, {
                  one: `It also holds # attachment (${size}).`,
                  other: `It also holds # attachments (${size}).`,
                }),
              files.alreadyPresent > 0 &&
                plural(files.alreadyPresent, {
                  one: '# attachment it refers to is already on this device and will be kept as it is.',
                  other: '# attachments it refers to are already on this device and will be kept as they are.',
                }),
              files.missing > 0 &&
                withoutAttachments &&
                (pendingChat
                  ? t`This chat was exported without attachments.`
                  : t`This backup was made without attachments.`),
              files.missing > 0 &&
                !withoutAttachments &&
                plural(files.missing, {
                  one: "# attachment it refers to is not in the file, so it won't open.",
                  other: "# attachments it refers to are not in the file, so they won't open.",
                }),
            ]
              .filter(Boolean)
              .join(' ')}
          </p>
        )}
        {summary.sensitive && hasSensitiveRows(summary.sensitive) && <SensitiveList sensitive={summary.sensitive} />}
        {archive && (
          <p className="text-sm text-muted-foreground">
            <Trans>
              If the import stops partway, what it has already restored stays, and syncs to your other devices. Import
              the same file again to finish.
            </Trans>
          </p>
        )}
        {archive && pendingChat && archive.ignoredTableNames.length > 0 && (
          <p className="text-sm text-muted-foreground">
            <Trans>This file also holds data that isn't part of the chat. It won't be imported.</Trans>
          </p>
        )}
        {isAccountMismatch && pendingChat && (
          <p className="text-sm text-muted-foreground" role="note">
            <Trans>This chat was exported by a different account ({importSourceEmail}).</Trans>
          </p>
        )}
        {isAccountMismatch && !pendingChat && (
          <Alert variant="destructive">
            <Trans>
              ⚠ This export was made by a different account ({importSourceEmail}). Importing it here will mix that data
              into your account. Confirm only if you intend to.
            </Trans>
          </Alert>
        )}
      </div>
    </TransferStepLayout>
  )
}
