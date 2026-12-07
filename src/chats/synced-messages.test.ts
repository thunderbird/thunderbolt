/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ThunderboltUIMessage } from '@/types'
import { describe, expect, it } from 'bun:test'
import { mergeSyncedMessages, toSavedSnapshot } from './synced-messages'

const userMessage = (id: string, text = 'Hi'): ThunderboltUIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
  metadata: {},
})

const assistantMessage = (id: string, text: string): ThunderboltUIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
  metadata: {},
})

const ids = (messages: ThunderboltUIMessage[] | null | undefined) => messages?.map((message) => message.id)

describe('mergeSyncedMessages', () => {
  it('appends messages saved after the ones held', () => {
    const current = [userMessage('a')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved }))).toEqual(['a', 'b'])
  })

  it('takes a reply that grew since the base', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Hel')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello there')]

    const merged = mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved })

    expect(merged?.[1]).toBe(saved[1])
    expect(merged?.[0]).toBe(current[0])
  })

  it('keeps a message changed here and not saved yet', () => {
    const base = [userMessage('a'), assistantMessage('b', 'Hel')]
    const current = [userMessage('a'), assistantMessage('b', 'Hello there')]
    const saved = [userMessage('a'), assistantMessage('b', 'Hello')]

    expect(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved })).toBeNull()
  })

  it('returns null when the saved messages match the ones held', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Hello')]
    const saved = current.map((message) => ({ ...message }))

    expect(mergeSyncedMessages({ current, base: new Map(), saved })).toBeNull()
  })

  it('drops a message deleted elsewhere', () => {
    const current = [userMessage('a'), assistantMessage('b', 'Old reply')]
    const saved = [userMessage('a'), assistantMessage('c', 'New reply')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(current), saved }))).toEqual(['a', 'c'])
  })

  it('does not restore a reply this device removed to regenerate it', () => {
    const base = [userMessage('a'), assistantMessage('b', 'First try')]
    const current = [userMessage('a'), assistantMessage('c', 'Second try')]
    const saved = [userMessage('a'), assistantMessage('b', 'First try'), assistantMessage('c', 'Second try')]

    expect(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved })).toBeNull()
  })

  it('keeps a message this device never saved at the end', () => {
    const base = [userMessage('a')]
    const current = [userMessage('a'), assistantMessage('local', '')]
    const saved = [userMessage('a'), userMessage('b')]

    expect(ids(mergeSyncedMessages({ current, base: toSavedSnapshot(base), saved }))).toEqual(['a', 'b', 'local'])
  })
})
