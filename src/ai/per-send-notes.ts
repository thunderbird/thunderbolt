/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ThunderboltUIMessage } from '@/types'
import { isVoiceModeActive, voiceModeSystemNote } from '@/voice/voice-mode'
import { askResponsesNoteFor, type ReadMessageCache } from '@/widgets/ask/message-asks'

/**
 * The per-send system notes both engines (the legacy pipeline in `fetch.ts`
 * and the agent harness) append after their volatile prompt, in order: the
 * voice self-context while voice is active, then the state of every ask in the
 * thread. One list for both, so a note added here reaches every engine. Skill
 * instructions are not here: each engine places those itself.
 */
export const loadPerSendNotes = async (
  messages: ThunderboltUIMessage[],
  readMessageCache: ReadMessageCache,
): Promise<string[]> => {
  const askNote = await askResponsesNoteFor(messages, readMessageCache)
  return [...(isVoiceModeActive() ? [voiceModeSystemNote] : []), ...(askNote ? [askNote] : [])]
}
