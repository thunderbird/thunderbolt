/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type FormEvent, useReducer, useRef } from 'react'
import { UnauthorizedError } from './api'
import { type ChatMessage, streamReply } from './chat'
import { describeError } from './error-message'
import type { PageContext } from './page-context'

type State = {
  messages: ChatMessage[]
  input: string
  isStreaming: boolean
  error: string | null
}

type Action =
  | { type: 'setInput'; input: string }
  | { type: 'send'; user: ChatMessage; assistant: ChatMessage }
  | { type: 'delta'; id: string; text: string }
  | { type: 'finished' }
  | { type: 'failed'; error: string }
  | { type: 'clear' }

const initialState: State = { messages: [], input: '', isStreaming: false, error: null }

export const chatReducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'setInput':
      return { ...state, input: action.input }
    case 'send':
      return {
        ...state,
        messages: [...state.messages, action.user, action.assistant],
        input: '',
        isStreaming: true,
        error: null,
      }
    case 'delta':
      return {
        ...state,
        messages: state.messages.map((message) =>
          message.id === action.id ? { ...message, content: message.content + action.text } : message,
        ),
      }
    case 'finished':
      return { ...state, isStreaming: false }
    case 'failed':
      // A reply that failed before any text arrived leaves no empty bubble behind the error.
      return {
        ...state,
        messages: state.messages.filter((message) => message.role === 'user' || message.content),
        isStreaming: false,
        error: action.error,
      }
    case 'clear':
      return initialState
  }
}

/** Reads the page to attach to the next question, or resolves null to send the question alone. */
export type ReadPage = () => Promise<PageContext | null>

/** One ephemeral conversation streamed from the backend; nothing is persisted. */
export const useChatState = (token: string, readPage: ReadPage, onUnauthorized: () => void) => {
  const [state, dispatch] = useReducer(chatReducer, initialState)
  const abortRef = useRef<AbortController | null>(null)

  const send = async () => {
    const content = state.input.trim()
    if (!content || state.isStreaming) {
      return
    }
    const page = await readPage()
    const user: ChatMessage = { id: crypto.randomUUID(), role: 'user', content, ...(page && { page }) }
    const assistant: ChatMessage = { id: crypto.randomUUID(), role: 'assistant', content: '' }
    dispatch({ type: 'send', user, assistant })

    const controller = new AbortController()
    abortRef.current = controller
    try {
      for await (const text of streamReply([...state.messages, user], token, controller.signal)) {
        dispatch({ type: 'delta', id: assistant.id, text })
      }
      dispatch({ type: 'finished' })
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        onUnauthorized()
        return
      }
      if (controller.signal.aborted) {
        dispatch({ type: 'finished' })
        return
      }
      dispatch({ type: 'failed', error: describeError(error, location.origin) })
    }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    send()
  }

  return {
    state,
    handleSubmit,
    send,
    setInput: (input: string) => dispatch({ type: 'setInput', input }),
    stop: () => abortRef.current?.abort(),
    clear: () => {
      abortRef.current?.abort()
      dispatch({ type: 'clear' })
    },
  }
}
