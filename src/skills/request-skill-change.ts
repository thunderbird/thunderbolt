/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useChatStore } from '@/chats/chat-store'
import type {
  PendingSkillChange,
  SkillChange,
  SkillChangeAnswer,
  SkillChangeOutcome,
  SkillChangeValues,
} from './skill-change'

/**
 * How long an unanswered confirmation waits before denying itself. The pending
 * tool call holds the model's turn open, so a prompt nobody answers must end.
 */
export const skillChangeTimeoutMs = 120_000

/**
 * Block until the user confirms a skill edit, denying on a deadline.
 *
 * Always settles, and says how: `denied` when the user refuses, `expired` when
 * the deadline passes, `unavailable` when the chat has no live session to ask.
 * Answered exactly once: a second answer to a settled request is dropped, and
 * the queue entry removed is the one the answer was given for.
 *
 * @param chatThreadId - the chat that provoked the edit, also its chat-store session key
 * @param change - the edit to show the user
 * @param validate - checks an edited slug before the user can approve it, so a clash is fixed in the panel
 * @param signal - the turn's abort signal; aborting settles the request as `unavailable` and takes the card and its panel down,
 *   so Stop never leaves a review whose approval would write after the reply has ended
 */
export const requestSkillChange = (
  chatThreadId: string,
  change: SkillChange,
  signal?: AbortSignal,
  validate?: PendingSkillChange['validate'],
): Promise<SkillChangeAnswer> =>
  new Promise<SkillChangeAnswer>((resolve) => {
    let settled = false

    const settle = (outcome: SkillChangeOutcome, values?: SkillChangeValues) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      useChatStore.getState().dequeueSkillChange(chatThreadId, pending)
      resolve({ outcome, values })
    }

    const onAbort = () => settle('unavailable')
    const timer = setTimeout(() => settle('expired'), skillChangeTimeoutMs)
    const pending: PendingSkillChange = { id: crypto.randomUUID(), change, decide: settle, validate }

    if (signal?.aborted || !useChatStore.getState().enqueueSkillChange(chatThreadId, pending)) {
      settle('unavailable')
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
