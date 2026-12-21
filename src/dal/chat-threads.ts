/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultChatTitle } from '@/lib/constants'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { createChatThread, getChatThread, type ChatThreadOrigin } from '../../shared/sync/dal/chat-threads'
import type { ChatThread } from '@/types'
import { getModel } from './models'

export * from '../../shared/sync/dal/chat-threads'

/**
 * Gets a specific chat thread by ID or create a new one with the provided ID.
 *
 * Pass `agentId` so the thread row stores the user's currently-selected agent
 * on creation. Existing threads are returned untouched — caller is responsible
 * for any subsequent updates via `updateChatThread`.
 *
 * The legacy isEncrypted column is retained for sync compatibility; new chats use 0.
 *
 * Origin fields are grouped rather than trailing positionally: they are all
 * optional and all nullable, so `(db, id, model, null, projectId)` gave no
 * clue at the call site which null was which.
 */
export const getOrCreateChatThread = async (
  db: AnyDrizzleDatabase,
  id: string,
  modelId: string,
  {
    agentId = null,
    projectId = null,
    miniAppId = null,
    isEncrypted,
  }: ChatThreadOrigin & { agentId?: string | null; isEncrypted?: 0 | 1 } = {},
): Promise<ChatThread> => {
  const thread = await getChatThread(db, id)

  if (thread?.id) {
    return thread
  }

  const model = await getModel(db, modelId)
  if (!model) {
    throw new Error('No model found')
  }

  await createChatThread(db, {
    id,
    title: defaultChatTitle,
    contextSize: null,
    triggeredBy: null,
    wasTriggeredByAutomation: 0,
    agentId,
    projectId,
    miniAppId,
    isEncrypted,
  })

  return (await getChatThread(db, id))! // We know the thread exists because we just created it
}
