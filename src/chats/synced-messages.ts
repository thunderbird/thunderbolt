/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ThunderboltUIMessage } from '@/types'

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

/** The base with these messages as this device just saved them. */
export const withSavedMessages = (base: SavedSnapshot, messages: ThunderboltUIMessage[]): SavedSnapshot =>
  new Map([...base, ...toSavedSnapshot(messages)])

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

/**
 * Whether the merged list ends on a different turn: a new trailing message, or a
 * failed empty reply that another device has since filled. A reply that only grows
 * is the same turn.
 */
export const replacesTrailingTurn = (current: ThunderboltUIMessage[], next: ThunderboltUIMessage[]): boolean =>
  current.at(-1)?.id !== next.at(-1)?.id || endsWithEmptyReply(current) !== endsWithEmptyReply(next)

/** A saved empty reply is a turn that already failed. */
export const endsWithEmptyReply = (messages: ThunderboltUIMessage[]): boolean => {
  const last = messages.at(-1)
  return last?.role === 'assistant' && !last.parts?.length
}
