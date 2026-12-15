/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getClock } from '@/testing-library'
import { useChatStore, type ChatSession } from '@/chats/chat-store'
import { requestSkillDelete, skillDeleteTimeoutMs } from './request-skill-delete'
import type { SkillDelete } from './skill-delete'

const skill: SkillDelete = { name: 'a', label: 'A', dependents: [] }
const queueOf = (id: string) => useChatStore.getState().sessions.get(id)?.skillDeleteQueue ?? []

beforeEach(() => {
  useChatStore.setState({
    sessions: new Map(
      ['chat-a', 'chat-b'].map((id) => [id, { id, skillDeleteQueue: [] } as unknown as ChatSession] as const),
    ),
  })
})
afterEach(() => useChatStore.setState({ sessions: new Map() }))

describe('requestSkillDelete', () => {
  it('queues on the chat that asked and leaves other chats alone', () => {
    void requestSkillDelete('chat-a', skill)

    expect(queueOf('chat-a')).toHaveLength(1)
    expect(queueOf('chat-b')).toHaveLength(0)
  })

  it('settles once: a second answer, even a conflicting one, is dropped', async () => {
    const outcome = requestSkillDelete('chat-a', skill)
    const [pending] = queueOf('chat-a')
    pending!.decide('approved')
    pending!.decide('denied')

    expect(await outcome).toBe('approved')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('answers the entry it was given for when two are queued', async () => {
    const first = requestSkillDelete('chat-a', skill)
    const second = requestSkillDelete('chat-a', { ...skill, name: 'b' })
    const [head, next] = queueOf('chat-a')
    head!.decide('denied')

    expect(await first).toBe('denied')
    expect(queueOf('chat-a')).toEqual([next!])
    next!.decide('approved')
    expect(await second).toBe('approved')
  })

  it('is unavailable when the chat has no session', async () => {
    expect(await requestSkillDelete('gone', skill)).toBe('unavailable')
  })

  it('expires when unanswered', async () => {
    const outcome = requestSkillDelete('chat-a', skill)
    await getClock().tickAsync(skillDeleteTimeoutMs)

    expect(await outcome).toBe('expired')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('settles as unavailable and removes the warning when the turn aborts', async () => {
    const controller = new AbortController()
    const outcome = requestSkillDelete('chat-a', skill, controller.signal)
    expect(queueOf('chat-a')).toHaveLength(1)

    controller.abort()

    expect(await outcome).toBe('unavailable')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('never queues for a turn that is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    expect(await requestSkillDelete('chat-a', skill, controller.signal)).toBe('unavailable')
    expect(queueOf('chat-a')).toHaveLength(0)
  })

  it('cancels every queued request for a chat, and no other chat', async () => {
    const first = requestSkillDelete('chat-a', skill)
    const second = requestSkillDelete('chat-a', { ...skill, name: 'b' })
    const other = requestSkillDelete('chat-b', skill)

    useChatStore.getState().cancelSkillDeletes('chat-a')

    expect(await Promise.all([first, second])).toEqual(['unavailable', 'unavailable'])
    expect(queueOf('chat-a')).toHaveLength(0)
    expect(queueOf('chat-b')).toHaveLength(1)
    queueOf('chat-b')[0]!.decide('denied')
    expect(await other).toBe('denied')
  })
})
