/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getClock } from '@/testing-library'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { requestSkillChange, skillChangeTimeoutMs } from './request-skill-change'
import type { SkillChange } from './skill-change'

const change: SkillChange = { kind: 'create', name: 'a', label: 'A', description: 'd', instruction: 'i' }
const queueOf = (id: string) => useChatStore.getState().sessions.get(id)?.skillChangeQueue ?? []

beforeEach(() => {
  useChatStore.setState({
    sessions: new Map(
      ['chat-a', 'chat-b'].map((id) => [id, { id, skillChangeQueue: [] } as unknown as ChatSession] as const),
    ),
  })
})
afterEach(() => useChatStore.setState({ sessions: new Map() }))

describe('requestSkillChange', () => {
  it('queues on the chat that asked and leaves other chats alone', () => {
    void requestSkillChange('chat-a', change)

    expect(queueOf('chat-a')).toHaveLength(1)
    expect(queueOf('chat-b')).toHaveLength(0)
  })

  it('settles once: a second answer, even a conflicting one, is dropped', async () => {
    const outcome = requestSkillChange('chat-a', change)
    const [pending] = queueOf('chat-a')
    pending!.decide('approved')
    pending!.decide('denied')

    expect((await outcome).outcome).toBe('approved')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('answers the entry it was given for when two are queued', async () => {
    const first = requestSkillChange('chat-a', change)
    const second = requestSkillChange('chat-a', { ...change, name: 'b' })
    const [head, next] = queueOf('chat-a')
    head!.decide('denied')

    expect((await first).outcome).toBe('denied')
    expect(queueOf('chat-a')).toEqual([next!])
    next!.decide('approved')
    expect((await second).outcome).toBe('approved')
  })

  it('carries the values the user approved and hands the panel its slug check', async () => {
    const validate = async () => null
    const answer = requestSkillChange('chat-a', change, undefined, validate)
    const [pending] = queueOf('chat-a')
    const values = { name: 'b', label: 'B', description: 'd', instruction: 'i' }
    pending!.decide('approved', values)

    expect(pending!.validate).toBe(validate)
    expect(await answer).toEqual({ outcome: 'approved', values })
  })

  it('is unavailable when the chat has no session', async () => {
    expect((await requestSkillChange('gone', change)).outcome).toBe('unavailable')
  })

  it('expires when unanswered', async () => {
    const outcome = requestSkillChange('chat-a', change)
    await getClock().tickAsync(skillChangeTimeoutMs)

    expect((await outcome).outcome).toBe('expired')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('settles as unavailable and removes the card when the turn aborts', async () => {
    const controller = new AbortController()
    const outcome = requestSkillChange('chat-a', change, controller.signal)
    expect(queueOf('chat-a')).toHaveLength(1)

    controller.abort()

    expect((await outcome).outcome).toBe('unavailable')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('never queues for a turn that is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    expect(await requestSkillChange('chat-a', change, controller.signal)).toEqual({
      outcome: 'unavailable',
      values: undefined,
    })
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('cancels every queued request for a chat, and no other chat', async () => {
    const first = requestSkillChange('chat-a', change)
    const second = requestSkillChange('chat-a', { ...change, name: 'b' })
    const other = requestSkillChange('chat-b', change)

    useChatStore.getState().cancelSkillChanges('chat-a')

    expect((await Promise.all([first, second])).map(({ outcome }) => outcome)).toEqual(['unavailable', 'unavailable'])
    expect(queueOf('chat-a')).toHaveLength(0)
    expect(queueOf('chat-b')).toHaveLength(1)
    queueOf('chat-b')[0]!.decide('denied')
    expect((await other).outcome).toBe('denied')
  })
})
