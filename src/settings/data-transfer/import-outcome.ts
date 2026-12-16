/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isMadeWithoutAttachments } from '@/dal/archive-format'
import type { ArchiveImportResult } from '@/dal/archive-import'
import type { ChatFileImport, ImportResult } from '@/dal/import'
import type { ConversationImportResult } from '@/lib/conversation-import/write-files'
import { fitsMemoryContext } from '@/memory/context'
import { importSummaryOf, type TransferJob } from '@/lib/transfer-job'

/** How a confirmed import ended, as the import dialog's last step shows it. */
export type ImportOutcome = {
  state: 'done' | 'failed'
  conversationSource?: string
  /** The chat a single-chat file held; null for a full backup. */
  chat: ChatFileImport | null
  chats: number
  messages: number
  /** Null for a JSON file, which holds no attachments. */
  files: ArchiveImportResult['files'] | null
  /** The backup was made without attachments, so its files are absent on purpose. */
  attachmentsExcluded: boolean
  /** Saved keys left out because they didn't match their connection. */
  skippedSecrets: number
  /** The imported memory is over the limit; it is kept intact and can be shortened in Settings. */
  memoryOverLimit: boolean
  /** Why a failed import failed, already translated. */
  error: string | null
}

/** Whether the import stored files: an archive, or a converted export whose messages refer to some. */
const hasFiles = (
  result: ImportResult | ArchiveImportResult | ConversationImportResult,
): result is ArchiveImportResult | ConversationImportResult => 'files' in result

/** The outcome of a confirmed import that finished or failed; null for any other job. */
export const importOutcomeOf = (job: TransferJob): ImportOutcome | null => {
  if (job.status === 'failed' && job.kind === 'import' && job.preview) {
    return {
      state: 'failed',
      chat: importSummaryOf(job.preview).chat,
      chats: 0,
      messages: 0,
      files: null,
      attachmentsExcluded: false,
      skippedSecrets: 0,
      memoryOverLimit: false,
      error: job.message,
    }
  }
  if (job.status !== 'finished' || job.outcome.kind !== 'import') {
    return null
  }
  const { result, preview } = job.outcome
  const upserted = (table: keyof ImportResult['tables']) => result.tables[table]?.upserted ?? 0
  const chats = upserted('chat_threads')
  const messages = upserted('chat_messages')
  const files = hasFiles(result) ? result.files : null
  const { memoryContent } = importSummaryOf(preview)
  return {
    state: 'done',
    conversationSource: preview.source === 'conversations' ? preview.conversations.source : undefined,
    chat: importSummaryOf(preview).chat,
    chats,
    messages,
    files,
    attachmentsExcluded: preview.source === 'archive' && isMadeWithoutAttachments(preview.archive.manifest),
    skippedSecrets: result.skippedSecrets,
    memoryOverLimit: memoryContent !== null && !fitsMemoryContext(memoryContent),
    error: null,
  }
}

/** Whether the outcome needs the user's attention: it failed, or left files (that were in the backup) or saved keys out. */
export const importNeedsAttention = (outcome: ImportOutcome): boolean =>
  outcome.state !== 'done' ||
  (!outcome.attachmentsExcluded && (outcome.files?.missing ?? 0) > 0) ||
  outcome.skippedSecrets > 0 ||
  outcome.memoryOverLimit
