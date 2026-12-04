/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ArchiveImportResult } from '@/dal/archive-import'
import type { ChatFileImport, ImportResult } from '@/dal/import'
import { importSummaryOf, type TransferJob } from '@/lib/transfer-job'

/** How a confirmed import ended, as the import dialog's last step and the Settings row show it. */
export type ImportOutcome = {
  state: 'done' | 'stopped' | 'failed'
  /** The chat a single-chat file held; null for a full backup. */
  chat: ChatFileImport | null
  chats: number
  messages: number
  /** Null for a JSON file, which holds no attachments. */
  files: ArchiveImportResult['files'] | null
  /** Saved keys left out because they didn't match their connection. */
  skippedSecrets: number
  /** Why a failed import failed, already translated. */
  error: string | null
}

const isArchiveResult = (result: ImportResult | ArchiveImportResult): result is ArchiveImportResult => 'files' in result

/** The outcome of a confirmed import that finished, stopped or failed; null for any other job. */
export const importOutcomeOf = (job: TransferJob): ImportOutcome | null => {
  if (job.status === 'failed' && job.kind === 'import' && job.preview) {
    return {
      state: 'failed',
      chat: importSummaryOf(job.preview).chat,
      chats: 0,
      messages: 0,
      files: null,
      skippedSecrets: 0,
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
  const files = isArchiveResult(result) ? result.files : null
  return {
    state: isArchiveResult(result) && result.stopped ? 'stopped' : 'done',
    chat: importSummaryOf(preview).chat,
    chats,
    messages,
    files,
    skippedSecrets: result.skippedSecrets,
    error: null,
  }
}

/** Whether the outcome needs the user's attention: it stopped, failed, or left files or saved keys out. */
export const importNeedsAttention = (outcome: ImportOutcome): boolean =>
  outcome.state !== 'done' || (outcome.files?.missing ?? 0) > 0 || outcome.skippedSecrets > 0
