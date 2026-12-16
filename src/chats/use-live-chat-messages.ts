/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { compilableQueryWatch } from '@powersync/common'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { usePowerSync } from '@powersync/react'
import { useEffect } from 'react'
import { useDatabase } from '@/contexts'
import { getChatMessages } from '@/dal/chat-messages'
import { useChatStore } from './chat-store'

/**
 * Keep an open chat current with its saved messages, so a turn another device
 * runs shows up here as it streams. Starts once the session exists.
 */
export const useLiveChatMessages = (id: string, isReady: boolean) => {
  const db = useDatabase()
  const powerSync = usePowerSync()

  useEffect(() => {
    if (!isReady) {
      return
    }
    const controller = new AbortController()
    const getInstance = () => useChatStore.getState().sessions.get(id)?.chatInstance
    // Retry, compaction and stop settle through session updates; merge what was skipped meanwhile.
    const unsubscribe = useChatStore.subscribe(() => getInstance()?.applySkippedSyncedMessages?.())
    compilableQueryWatch(
      powerSync,
      toCompilableQuery(getChatMessages(db, id)),
      {
        onResult: (messages) => {
          if (!controller.signal.aborted) {
            getInstance()?.applySyncedMessages?.(messages)
          }
        },
        onError: (error) => {
          if (!controller.signal.aborted) {
            console.error('Failed to refresh chat messages:', error)
          }
        },
      },
      { signal: controller.signal },
    )
    return () => {
      unsubscribe()
      controller.abort()
    }
  }, [db, powerSync, id, isReady])
}
