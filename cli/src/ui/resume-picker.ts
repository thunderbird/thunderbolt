/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** `/resume`: lists earlier chats, loads the picked one into the harness, and keeps recording into it. */

import { buildAgentHistory, splitCompactedHistory } from '../../../shared/agent-core/seed-history.ts'
import type { TurnUIMessage } from '../../../shared/agent-core/turn-to-ui-message.ts'
import type { AnyDrizzleDatabase } from '../../../shared/sync/database.ts'
import { getChatMessages } from '../../../shared/sync/dal/chat-messages.ts'
import { getAllChatThreads } from '../../../shared/sync/dal/chat-threads.ts'
import type { ChatMessage, ChatThread } from '../../../shared/sync/dal/types.ts'
import type { SessionRecorder } from '../db/session-recorder.ts'
import type { CommandOutcome, HarnessRuntime, ProviderManagerIO } from '../provider-runtime/types.ts'

/** What `/resume` reads from and records into: the open history database, or why there is none. */
export type ResumeTarget =
  | { readonly db: AnyDrizzleDatabase; readonly recorder: SessionRecorder }
  | { readonly error: Error }

/** Runs `/resume` with the text after the command, using the front end's picker and output. */
export type ResumeHandler = (
  args: string | undefined,
  io: Pick<ProviderManagerIO, 'choose' | 'write'>,
) => Promise<CommandOutcome>

/** `getAllChatThreads` also selects each chat's last activity id, which its row type does not name. */
type ListedThread = ChatThread & { readonly lastActivityId: string }

const toTurnMessage = ({ id, role, parts, metadata }: ChatMessage): TurnUIMessage => ({
  id,
  role,
  parts: parts ?? [],
  metadata: metadata ?? undefined,
})

const handled: CommandOutcome = { kind: 'handled' }
const relativeTimeFormat = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
const relativeUnits = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
] as const

/** Milliseconds since the epoch encoded in a UUIDv7 (its first 48 bits). */
const uuidv7Time = (id: string): number => Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)

/**
 * Formats how long ago a UUIDv7 was minted, such as "3 hours ago" or "yesterday".
 *
 * @param id - a UUIDv7, such as a thread's last activity id
 * @param now - the current time in epoch milliseconds
 */
export const relativeTimeFromId = (id: string, now: number = Date.now()): string => {
  const seconds = Math.round((uuidv7Time(id) - now) / 1000)
  const [unit, size] = relativeUnits.find(([, size]) => Math.abs(seconds) >= size) ?? ['minute', 60]
  return relativeTimeFormat.format(Math.trunc(seconds / size), unit)
}

/**
 * Builds the `/resume [--all]` handler. Without `--all` it lists the chats started in `cwd`; with it, every chat.
 * Picking one replaces the harness history with it and records new turns into it, leaving its stored `cwd` alone.
 *
 * @param options.target - the history database and recorder, or the error that kept them from opening
 * @param options.harness - the runtime that receives the picked history
 * @param options.cwd - the folder this session runs in
 */
export const createResumeHandler = ({
  target,
  harness,
  cwd,
}: {
  target: ResumeTarget
  harness: Pick<HarnessRuntime, 'subscribe' | 'loadHistory'>
  cwd: string
}): ResumeHandler => {
  let running = false
  harness.subscribe((event) => {
    if (event.type === 'agent_start') running = true
    if (event.type === 'agent_end') running = false
  })

  return async (args, io) => {
    if (args !== undefined && args !== '--all') {
      io.write('Usage: /resume [--all]\n')
      return handled
    }
    if ('error' in target) {
      io.write(`Chat history is unavailable: ${target.error.message}\n`)
      return handled
    }
    if (running) {
      io.write('Wait for the current turn to finish before resuming a chat.\n')
      return handled
    }
    const all = args === '--all'
    // A run that just ended may still be saving; list and load only after it lands.
    await target.recorder.flush()
    const threads = (await getAllChatThreads(target.db, all ? {} : { cwd })) as ListedThread[]
    if (threads.length === 0) {
      io.write(all ? 'No earlier chats.\n' : 'No earlier chats in this folder. Use /resume --all to see every chat.\n')
      return handled
    }
    const now = Date.now()
    const items = threads.map((thread) => {
      const when = relativeTimeFromId(thread.lastActivityId, now)
      return {
        id: thread.id,
        label: thread.title || 'Untitled chat',
        description: thread.cwd && thread.cwd !== cwd ? `${when} · ${thread.cwd}` : when,
      }
    })
    const pickedId = await io.choose('Resume a chat', items)
    const picked = threads.find((thread) => thread.id === pickedId)
    if (!picked) return handled

    const stored = (await getChatMessages(target.db, picked.id)).map(toTurnMessage)
    const { compaction, messages } = splitCompactedHistory(stored)
    await harness.loadHistory({ messages: buildAgentHistory(messages), checkpoint: compaction })
    target.recorder.switchTo(picked.id)
    io.write(
      `Resumed "${picked.title || 'Untitled chat'}" (${stored.length} ${stored.length === 1 ? 'message' : 'messages'})\n`,
    )
    return handled
  }
}
