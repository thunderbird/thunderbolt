/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatStore } from '@/chats/chat-store'
import type { PendingSkillDelete, SkillDelete, SkillDeleteOutcome } from './skill-delete'

/**
 * How long an unanswered confirmation waits before denying itself. The pending
 * tool call holds the model's turn open, so a warning nobody answers must end.
 */
export const skillDeleteTimeoutMs = 120_000

/**
 * Block until the user confirms deleting a skill, denying on a deadline.
 *
 * Always settles, and says how: `denied` when the user refuses, `expired` when
 * the deadline passes, `unavailable` when the chat has no live session to ask.
 * Answered exactly once: a second answer to a settled request is dropped, and
 * the queue entry removed is the one the answer was given for.
 *
 * @param chatThreadId - the chat that asked, also its chat-store session key
 * @param skill - the skill to name in the warning
 * @param signal - the turn's abort signal; aborting settles the request as `unavailable` and takes the warning down,
 *   so Stop never leaves a question whose answer would delete after the reply has ended
 */
export const requestSkillDelete = (
  chatThreadId: string,
  skill: SkillDelete,
  signal?: AbortSignal,
): Promise<SkillDeleteOutcome> =>
  new Promise<SkillDeleteOutcome>((resolve) => {
    let settled = false

    const settle = (outcome: SkillDeleteOutcome) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      useChatStore.getState().dequeueSkillDelete(chatThreadId, pending)
      resolve(outcome)
    }

    const onAbort = () => settle('unavailable')
    const timer = setTimeout(() => settle('expired'), skillDeleteTimeoutMs)
    const pending: PendingSkillDelete = { id: crypto.randomUUID(), skill, decide: settle }

    if (signal?.aborted || !useChatStore.getState().enqueueSkillDelete(chatThreadId, pending)) {
      settle('unavailable')
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
