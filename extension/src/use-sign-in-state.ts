/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type FormEvent, useReducer } from 'react'
import { requestSignInCode, verifySignInCode } from './api'
import { describeError } from './error-message'

type Step = 'email' | 'code' | 'waitlisted'

type State = {
  step: Step
  email: string
  code: string
  challengeToken: string | null
  isPending: boolean
  error: string | null
}

type Action =
  | { type: 'setEmail'; email: string }
  | { type: 'setCode'; code: string }
  | { type: 'submit' }
  | { type: 'codeSent'; challengeToken: string }
  | { type: 'waitlisted' }
  | { type: 'failed'; error: string }
  | { type: 'restart' }

const initialState: State = { step: 'email', email: '', code: '', challengeToken: null, isPending: false, error: null }

export const signInReducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'setEmail':
      return { ...state, email: action.email }
    case 'setCode':
      return { ...state, code: action.code.replace(/\D/g, '').slice(0, 8) }
    case 'submit':
      return { ...state, isPending: true, error: null }
    case 'codeSent':
      return { ...state, step: 'code', challengeToken: action.challengeToken, isPending: false }
    case 'waitlisted':
      return { ...state, step: 'waitlisted', isPending: false }
    case 'failed':
      return { ...state, isPending: false, error: action.error }
    case 'restart':
      return { ...initialState, email: state.email }
  }
}

/** Email-code sign-in: request a code, then trade it for a bearer token passed to `onSignedIn`. */
export const useSignInState = (onSignedIn: (token: string) => void) => {
  const [state, dispatch] = useReducer(signInReducer, initialState)

  const submitEmail = async () => {
    const result = await requestSignInCode(state.email.trim().toLowerCase())
    dispatch(
      result.status === 'sent' ? { type: 'codeSent', challengeToken: result.challengeToken } : { type: 'waitlisted' },
    )
  }

  const submitCode = async (challengeToken: string) => {
    const token = await verifySignInCode(state.email.trim().toLowerCase(), state.code, challengeToken)
    onSignedIn(token)
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    dispatch({ type: 'submit' })
    try {
      if (state.step === 'code' && state.challengeToken) {
        await submitCode(state.challengeToken)
        return
      }
      await submitEmail()
    } catch (error) {
      dispatch({ type: 'failed', error: describeError(error, location.origin) })
    }
  }

  return {
    state,
    handleSubmit,
    setEmail: (email: string) => dispatch({ type: 'setEmail', email }),
    setCode: (code: string) => dispatch({ type: 'setCode', code }),
    restart: () => dispatch({ type: 'restart' }),
  }
}
