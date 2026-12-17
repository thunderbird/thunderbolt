/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withChatMessages } from '@/db/powersync/cloud-chat'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import type { UserDataExport } from '@/dal'
import { chatExportFilenameFor } from '@/lib/export-download'
import { trackEvent } from '@/lib/posthog'
import { defaultExportPlatformDeps, startArchiveExport, type ExportPlatformDeps } from '@/lib/start-archive-export'
import { getTransferJob } from '@/lib/transfer-job'
import { msg } from '@lingui/core/macro'
import { useCallback, useState } from 'react'

const isChatExportRunning = () => {
  const job = getTransferJob()
  return job.status === 'running' && job.kind === 'chat-export'
}

/** The chat to export. The title names the file before anything is read, so the save picker opens at once. */
export type ExportedChat = { id: string; title: string | null }

const exportFailed = msg`Something went wrong while exporting.`

/**
 * Saves one chat, with its attachments if the user keeps them, as a ZIP that Settings → Preferences → Data → Import Data reads back. The
 * export runs as the tab's transfer job, which `ExportChatNotice` shows. A refusal because another job is running is
 * kept here for the sidebar to show, since the menu that started the export has closed by then. Error text is
 * translated when it is stored, so it stays in the language the user had at that moment.
 */
export const useExportChat = (
  db: AnyDrizzleDatabase,
  attributedTo: UserDataExport['user'],
  deps: ExportPlatformDeps = defaultExportPlatformDeps,
) => {
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [pendingChat, setPendingChat] = useState<ExportedChat | null>(null)
  const { id, email } = attributedTo

  /** Opens the options step for `chat`. */
  const requestExport = useCallback((chat: ExportedChat) => setPendingChat(chat), [])
  const cancelExport = useCallback(() => setPendingChat(null), [])

  /** Runs synchronously up to the save picker, which needs the click's activation. */
  const startExport = useCallback(
    (chat: ExportedChat, includeFiles: boolean) => {
      setPendingChat(null)
      const refused = startArchiveExport({
        kind: 'chat-export',
        filename: chatExportFilenameFor(chat.title, new Date()),
        deps,
        fallback: exportFailed,
        run: async (sink, { report, signal }) => {
          // Loaded on demand: the sidebar is in the entry bundle, and the archive code (zip.js) isn't.
          const { exportArchive } = await import('@/dal/archive-export')
          const result = await withChatMessages(
            chat.id,
            () =>
              exportArchive(db, { kind: 'chat', threadId: chat.id }, { id, email }, sink, report, signal, {
                includeFiles,
              }),
            signal,
          )
          trackEvent('chat_export')
          return result
        },
      })
      // A chat export already running shows its own card, which is answer enough.
      setErrorMessage(refused && !isChatExportRunning() ? refused : null)
    },
    [db, id, email, deps],
  )

  const dismissError = useCallback(() => setErrorMessage(null), [])

  return { pendingChat, requestExport, cancelExport, startExport, errorMessage, dismissError }
}
