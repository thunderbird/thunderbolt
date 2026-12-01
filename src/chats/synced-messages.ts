/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { convertDbChatMessageToUIMessage } from '@/lib/utils'
import type { ChatMessage, ThunderboltUIMessage } from '@/types'
import { type ChatSession, useChatStore } from './chat-store'

/** Message content as saved: what a reload would show. */
type MessageContent = Pick<ThunderboltUIMessage, 'role' | 'parts' | 'metadata'>

const contentKeys = new WeakMap<MessageContent, string>()

/** Serialized content of a message, cached per object since in-memory messages are compared on every change. */
const contentKey = (message: MessageContent): string => {
  const cached = contentKeys.get(message)
  if (cached !== undefined) {
    return cached
  }
  const key = JSON.stringify([message.role, message.parts, message.metadata ?? {}])
  contentKeys.set(message, key)
  return key
}

/** Saved content of each message, by id. */
export type SavedSnapshot = ReadonlyMap<string, string>

/** Snapshot of the given messages, used as the base of the next merge. */
export const toSavedSnapshot = (messages: ThunderboltUIMessage[]): SavedSnapshot =>
  new Map(messages.map((message) => [message.id, contentKey(message)]))

type MergeInput = {
  /** The messages the session holds. */
  current: ThunderboltUIMessage[]
  /** The saved messages as of the previous merge. */
  base: SavedSnapshot
  /** The saved messages now. */
  saved: ThunderboltUIMessage[]
}

/** A message this device changed after the base was read, and has not saved yet. */
const hasLocalChange = (message: ThunderboltUIMessage, base: SavedSnapshot): boolean =>
  contentKey(message) !== base.get(message.id)

/** Whether this device removed a saved message, as a regenerate does with the reply it replaces. */
const isRemovedHere = (message: ThunderboltUIMessage, base: SavedSnapshot): boolean =>
  contentKey(message) === base.get(message.id)

/** The version of a saved message to show: the held one unless only the saved one changed. */
const pickMessage = (
  message: ThunderboltUIMessage,
  held: ThunderboltUIMessage | undefined,
  base: SavedSnapshot,
): ThunderboltUIMessage | null => {
  if (!held) {
    return isRemovedHere(message, base) ? null : message
  }
  const keepHeld = contentKey(held) === contentKey(message) || hasLocalChange(held, base)
  return keepHeld ? held : message
}

/**
 * Three-way merge of a session's messages with the saved ones. A saved change
 * replaces or restores a message only when this device left it unchanged since the
 * base, so a write still on its way to the database is never rolled back. Messages
 * this device never saved stay at the end. Null when nothing changes.
 */
export const mergeSyncedMessages = ({ current, base, saved }: MergeInput): ThunderboltUIMessage[] | null => {
  const currentById = new Map(current.map((message) => [message.id, message]))
  const savedIds = new Set(saved.map((message) => message.id))

  const merged = saved.flatMap((message) => pickMessage(message, currentById.get(message.id), base) ?? [])
  // A message gone from the saved list was deleted elsewhere, unless this device never saved it.
  const unsaved = current.filter((message) => !savedIds.has(message.id) && hasLocalChange(message, base))
  const next = [...merged, ...unsaved]

  const unchanged = next.length === current.length && next.every((message, index) => message === current[index])
  return unchanged ? null : next
}

type ChatInstance = ChatSession['chatInstance']

const savedBases = new WeakMap<ChatInstance, SavedSnapshot>()

/** Record the messages a session was hydrated from as the base of its first merge. */
export const recordSavedMessages = (chatInstance: ChatInstance, messages: ThunderboltUIMessage[]): void => {
  savedBases.set(chatInstance, toSavedSnapshot(messages))
}

/**
 * A session with work in flight on this device owns its messages until that work
 * settles: a live request (including one unwinding after Stop), an auto-retry
 * waiting to fire, or a compaction. A stopped or failed turn that has settled is
 * not busy.
 */
const isBusy = (session: ChatSession): boolean => {
  const { status } = session.chatInstance
  const isRetrying = session.retryCount > 0 && !session.retriesExhausted
  return status === 'submitted' || status === 'streaming' || isRetrying || session.compactionStatus === 'compacting'
}

/** A saved empty reply is a turn that already failed. */
export const endsWithEmptyReply = (messages: ThunderboltUIMessage[]): boolean => {
  const last = messages.at(-1)
  return last?.role === 'assistant' && !last.parts?.length
}

const syncedMessages = new WeakSet<ThunderboltUIMessage>()

/**
 * Whether a message reached the session from the saved rows rather than from this
 * device's own turn. A prompt that did belongs to the device that sent it, so
 * automation leaves it alone.
 */
export const isSyncedMessage = (message: ThunderboltUIMessage | undefined): boolean =>
  message !== undefined && syncedMessages.has(message)

/**
 * Bring an idle session up to date with its saved messages: turns another device
 * runs, or messages that finished downloading after the chat opened.
 */
export const applySyncedMessages = (sessionId: string, savedRows: ChatMessage[]): void => {
  const session = useChatStore.getState().sessions.get(sessionId)
  if (!session || isBusy(session)) {
    return
  }
  const { chatInstance } = session
  const current = chatInstance.messages
  const saved = savedRows.map(convertDbChatMessageToUIMessage) as ThunderboltUIMessage[]
  const base = savedBases.get(chatInstance)
  if (!base) {
    throw new Error(`Chat session ${sessionId} has no saved base; sessions record one when they hydrate`)
  }
  recordSavedMessages(chatInstance, saved)

  const next = mergeSyncedMessages({ current, base, saved })
  if (!next) {
    return
  }
  const held = new Set(current)
  next.filter((message) => !held.has(message)).forEach((message) => syncedMessages.add(message))
  // Retry and error state describe the trailing turn, so only a new trailing message resets them.
  if (next.at(-1) !== current.at(-1)) {
    chatInstance.clearError()
    useChatStore.getState().updateSession(sessionId, { retryCount: 0, retriesExhausted: endsWithEmptyReply(next) })
  }
  chatInstance.messages = next
}
