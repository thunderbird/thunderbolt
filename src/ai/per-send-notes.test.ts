/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ThunderboltUIMessage } from '@/types'
import { setVoiceModeActive, voiceModeSystemNote } from '@/voice/voice-mode'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { loadPerSendNotes } from './per-send-notes'

const quiz = {
  id: 'quiz',
  role: 'assistant',
  parts: [
    {
      type: 'text',
      text: `<widget:ask mode="choice" prompt="Q1" options='[{"id":"a","text":"A"},{"id":"b","text":"B"}]' />`,
    },
  ],
} as ThunderboltUIMessage

describe('loadPerSendNotes', () => {
  afterEach(() => setVoiceModeActive(false))

  test('lists the voice note, then the ask note, for every engine', async () => {
    setVoiceModeActive(true)
    const notes = await loadPerSendNotes(
      [quiz],
      mock(async () => null),
    )

    expect(notes[0]).toBe(voiceModeSystemNote)
    expect(notes[1]).toContain('1. "Q1" — not answered yet')
    expect(notes).toHaveLength(2)
  })

  test('is empty for a plain conversation with voice off, and reads no cache', async () => {
    const readCache = mock(async (_id: string) => null)
    const plain = { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'Hi' }] } as ThunderboltUIMessage

    expect(await loadPerSendNotes([plain], readCache)).toEqual([])
    expect(readCache).not.toHaveBeenCalled()
  })
})
