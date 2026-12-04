/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The one place the app deletes chats. Deleting a chat soft-deletes it and its messages in the database, then
 * clears what this device cached for those messages outside it: the link preview cache. UI code calls these
 * rather than the DAL, so a new delete button cannot leave a deleted chat's links and thumbnails on the device.
 *
 * Project deletion keeps its chats (`softDeleteProject`), so it does not come through here.
 */

import { deleteChatThread, deleteNonProjectChatThreads } from '@/dal'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { forgetCachedPreviews } from '@/widgets/link-preview'

/**
 * Delete one chat and its messages, and clear their cached link previews from this device.
 *
 * @param db - The app database.
 * @param id - The chat thread to delete.
 */
export const deleteChat = async (db: AnyDrizzleDatabase, id: string): Promise<void> =>
  forgetCachedPreviews(await deleteChatThread(db, id))

/**
 * Delete every chat outside a project, and clear their cached link previews from this device.
 *
 * @param db - The app database.
 */
export const deleteNonProjectChats = async (db: AnyDrizzleDatabase): Promise<void> =>
  forgetCachedPreviews(await deleteNonProjectChatThreads(db))
