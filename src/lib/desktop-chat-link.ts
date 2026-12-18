/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { validate as isUuid } from 'uuid'
import { getChatThread } from '@/dal/chat-threads'
import type { AnyDrizzleDatabase } from '@/db/database-interface'

/** The scheme the desktop app registers in `tauri.conf.json` (`plugins.deep-link.desktop`). */
export const desktopScheme = 'thunderbolt'

/** Segment that opens a blank chat when the web page has no saved chat to hand over. */
const newChatSegment = 'new'

/**
 * Builds the link that launches the desktop app on a chat. A chat id that is not a UUID
 * (the unsaved `/chats/new` draft, or no chat at all) opens a new chat instead.
 */
export const buildDesktopChatLink = (chatId?: string | null): string =>
  `${desktopScheme}://chat/${chatId && isUuid(chatId) ? chatId : newChatSegment}`

/**
 * Parses `thunderbolt://chat/<uuid|new>` into the in-app chat route. Returns null for any other
 * scheme, host, path shape or id, so a link can only ever navigate to a chat route — never to an
 * arbitrary route or URL. Query and fragment are ignored.
 */
export const parseDesktopChatLink = (url: URL): string | null => {
  if (url.protocol !== `${desktopScheme}:` || url.hostname !== 'chat') {
    return null
  }
  const [, id, ...rest] = url.pathname.split('/')
  if (!id || rest.length > 0) {
    return null
  }
  return id === newChatSegment || isUuid(id) ? `/chats/${id}` : null
}

const newChatPath = '/chats/new'

/**
 * Picks where a parsed desktop chat link lands. A chat that is not in this device's database —
 * never saved (the web page was on a blank draft), not synced yet, or deleted — opens the new chat
 * screen instead of a Not Found page. Callers get `isNew` so they can start a blank composer.
 */
export const resolveDesktopChatPath = async (
  db: AnyDrizzleDatabase,
  chatPath: string,
): Promise<{ path: string; isNew: boolean }> => {
  const id = chatPath.slice('/chats/'.length)
  const exists = chatPath !== newChatPath && (await getChatThread(db, id)) !== null
  return exists ? { path: chatPath, isNew: false } : { path: newChatPath, isNew: true }
}
