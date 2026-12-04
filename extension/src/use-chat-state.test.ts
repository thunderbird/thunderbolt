/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { chatReducer } from './use-chat-state'

const empty = { messages: [], input: 'hi', isStreaming: false, error: null }
const user = { id: 'u', role: 'user' as const, content: 'hi' }
const assistant = { id: 'a', role: 'assistant' as const, content: '' }

describe('chatReducer', () => {
  it('appends both messages and clears the input on send', () => {
    const state = chatReducer(empty, { type: 'send', user, assistant })
    expect(state.messages).toEqual([user, assistant])
    expect(state.input).toBe('')
    expect(state.isStreaming).toBe(true)
  })

  it('appends deltas to the matching message only', () => {
    const sent = chatReducer(empty, { type: 'send', user, assistant })
    const state = chatReducer(chatReducer(sent, { type: 'delta', id: 'a', text: 'Hel' }), {
      type: 'delta',
      id: 'a',
      text: 'lo',
    })
    expect(state.messages.map((message) => message.content)).toEqual(['hi', 'Hello'])
  })

  it('keeps the partial reply when streaming fails', () => {
    const sent = chatReducer(chatReducer(empty, { type: 'send', user, assistant }), {
      type: 'delta',
      id: 'a',
      text: 'x',
    })
    const state = chatReducer(sent, { type: 'failed', error: 'boom' })
    expect(state).toMatchObject({ isStreaming: false, error: 'boom' })
    expect(state.messages[1].content).toBe('x')
  })

  it('drops the empty reply when streaming fails before any text', () => {
    const state = chatReducer(chatReducer(empty, { type: 'send', user, assistant }), { type: 'failed', error: 'boom' })
    expect(state.messages).toEqual([user])
  })
})
