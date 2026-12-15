/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { signInWithOtp } from '@/lib/sign-in-with-otp'
import type { AuthClient } from '@/contexts/auth-context'
import { useHttpClient } from '@/contexts/http-client-context'
import type { WaitlistJoinResponse } from '@shared/waitlist'
import { i18n } from '@/i18n'
import { msg } from '@lingui/core/macro'
import { otpLength } from '@/lib/constants'
import { useAnonymousPromotionAnalytics } from '@/lib/analytics/use-anonymous-promotion-analytics'
import { getOtpErrorMessage } from '@/lib/otp-error-messages'
import { isPasskeyCancellation, signInWithPasskey } from '@/lib/passkey'
import { isValidEmailFormat } from '@/lib/utils'
import { useReducer, type FormEvent } from 'react'
import { useAuthAttempt } from '@/hooks/use-auth-attempt'
import { HttpError, type HttpClient } from '@/lib/http'

const joinFailed = msg`Something went wrong. Please try again.`
const resendFailed = msg`Failed to resend verification code. Please check your connection.`
const verifyFailed = msg`Verification failed. Please try again.`
const passkeyFailed = msg`Couldn't sign in with your passkey. Please try again or use your email.`

type AccountEntryStatus = 'idle' | 'joining' | 'checkEmail' | 'resending' | 'verifying' | 'passkey' | 'error'

type State = {
  email: string
  otp: string
  challengeToken: string
  status: AccountEntryStatus
  errorMessage: string
}

type Action =
  | { type: 'SET_EMAIL'; payload: string }
  | { type: 'SET_OTP'; payload: string }
  | { type: 'START_JOINING' }
  | { type: 'START_RESENDING' }
  | { type: 'RESEND_ERROR'; payload: string }
  | { type: 'CANCEL_JOINING' }
  | { type: 'JOIN_SUCCESS'; payload: Partial<WaitlistJoinResponse> }
  | { type: 'JOIN_ERROR'; payload: string }
  | { type: 'START_VERIFYING' }
  | { type: 'VERIFY_ERROR'; payload: string }
  | { type: 'RESET' }
  | { type: 'PASSKEY_START' }
  | { type: 'PASSKEY_ERROR'; payload: string }
  | { type: 'PASSKEY_CANCEL' }

const initialState: State = {
  email: '',
  otp: '',
  challengeToken: '',
  status: 'idle',
  errorMessage: '',
}

const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'SET_EMAIL':
      return { ...state, email: action.payload, errorMessage: '' }
    case 'SET_OTP':
      return { ...state, otp: action.payload }
    case 'START_JOINING':
      return { ...state, status: 'joining', errorMessage: '' }
    case 'START_RESENDING':
      return { ...state, status: 'resending', otp: '', errorMessage: '' }
    case 'RESEND_ERROR':
      return { ...state, status: 'checkEmail', errorMessage: action.payload }
    case 'CANCEL_JOINING':
      return { ...state, status: 'idle' }
    case 'JOIN_SUCCESS':
      return {
        ...state,
        status: 'checkEmail',
        challengeToken: action.payload.challengeToken ?? '',
      }
    case 'JOIN_ERROR':
      return { ...state, status: 'error', errorMessage: action.payload }
    case 'START_VERIFYING':
      return { ...state, status: 'verifying', errorMessage: '' }
    case 'VERIFY_ERROR':
      return { ...state, status: 'checkEmail', otp: '', errorMessage: action.payload }
    case 'RESET':
      return initialState
    case 'PASSKEY_START':
      return { ...state, status: 'passkey', errorMessage: '' }
    case 'PASSKEY_ERROR':
      return { ...state, status: 'error', errorMessage: action.payload }
    case 'PASSKEY_CANCEL':
      return { ...state, status: 'idle', errorMessage: '' }
    default:
      return state
  }
}

type UseAccountEntryStateOptions = {
  authClient: AuthClient
  onSuccess?: () => void
  prepareSignIn?: (signal: AbortSignal) => Promise<HttpClient | null>
}

/**
 * State hook for the shared email and passkey sign-in flow.
 * Handles email submission via the waitlist API, then OTP verification for approved users.
 * The caller reacts to the authenticated session; post-sign-in work can finish after the form unmounts.
 * After a successful sign-in the status stays `verifying` (or `passkey`), which keeps the form locked until its host
 * redirects, closes or moves to the next step. A host that outlives the form must not treat that status as busy.
 *
 * Every submission shows the same check-email flow; access and waitlist details stay in email.
 */
export const useAccountEntryState = ({ authClient, onSuccess, prepareSignIn }: UseAccountEntryStateOptions) => {
  const httpClient = useHttpClient()
  const analytics = useAnonymousPromotionAnalytics()
  const [state, dispatch] = useReducer(reducer, initialState)
  const operation = useAuthAttempt()

  const isValidEmail = isValidEmailFormat(state.email.trim())

  const sendCode = async (resend: boolean): Promise<boolean> => {
    const trimmedEmail = state.email.trim()
    if (!trimmedEmail || !isValidEmailFormat(trimmedEmail)) {
      return false
    }

    const attempt = operation.begin()
    if (!attempt) {
      return false
    }
    dispatch({ type: resend ? 'START_RESENDING' : 'START_JOINING' })

    try {
      const client = prepareSignIn ? await prepareSignIn(attempt.signal) : httpClient
      if (!attempt.isCurrent()) {
        return false
      }
      if (!client) {
        dispatch({ type: 'CANCEL_JOINING' })
        return false
      }
      const response = await client
        .post('waitlist/join', { json: { email: trimmedEmail }, signal: attempt.signal, timeout: 15_000 })
        .json<Partial<WaitlistJoinResponse>>()

      if (attempt.isCurrent()) {
        dispatch({ type: 'JOIN_SUCCESS', payload: response })
        return true
      }
      return false
    } catch (error) {
      const rateLimited = error instanceof HttpError && error.response.status === 429
      if (!rateLimited && !attempt.isCancellation(error)) {
        console.error('Waitlist join error:', error)
      }
      if (attempt.isCurrent()) {
        const message = rateLimited
          ? msg`Please wait a moment before requesting another code.`
          : resend
            ? resendFailed
            : joinFailed
        dispatch({ type: resend ? 'RESEND_ERROR' : 'JOIN_ERROR', payload: i18n._(message) })
      }
      attempt.finish('failed')
      return false
    } finally {
      attempt.finish()
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    await sendCode(false)
  }

  const handleOtpComplete = async (value: string) => {
    if (value.length !== otpLength) {
      return
    }

    const attempt = operation.begin()
    if (!attempt) {
      return
    }
    dispatch({ type: 'START_VERIFYING' })

    try {
      await analytics.captureAnonymousSession(authClient)
      if (!attempt.isCurrent()) {
        return
      }
      const result = await signInWithOtp(authClient, {
        email: state.email.trim(),
        otp: value,
        challengeToken: state.challengeToken,
        signal: attempt.signal,
        onSyncSignIn: attempt.commit,
        onAuthenticated: attempt.commit,
      })

      if (!attempt.isCurrent() && !attempt.isCommitted()) {
        return
      }

      if (result.error) {
        if (attempt.isCurrent()) {
          dispatch({ type: 'VERIFY_ERROR', payload: i18n._(getOtpErrorMessage(result.error, 'code')) })
        }
        return
      }

      analytics.onPromotionSuccess()
      onSuccess?.()
    } catch (error) {
      if (!attempt.isCancellation(error)) {
        console.error('OTP verification error:', error)
      }
      if (attempt.isCurrent()) {
        dispatch({ type: 'VERIFY_ERROR', payload: i18n._(verifyFailed) })
      }
      attempt.finish('failed')
    } finally {
      attempt.finish()
    }
  }

  const handlePasskeySignIn = async () => {
    const attempt = operation.begin()
    if (!attempt) {
      return
    }
    dispatch({ type: 'PASSKEY_START' })

    try {
      await analytics.captureAnonymousSession(authClient)
      if (!attempt.isCurrent()) {
        return
      }
      await signInWithPasskey(authClient, {
        signal: attempt.signal,
        onSyncSignIn: attempt.commit,
        onAuthenticated: attempt.commit,
      })

      if (!attempt.isCurrent() && !attempt.isCommitted()) {
        return
      }

      analytics.onPromotionSuccess()

      onSuccess?.()
    } catch (error) {
      const cancelled = !attempt.isCommitted() && (isPasskeyCancellation(error) || attempt.isCancellation(error))
      if (!cancelled) {
        console.error('Passkey sign-in error:', error)
      }
      if (attempt.isCurrent()) {
        dispatch(cancelled ? { type: 'PASSKEY_CANCEL' } : { type: 'PASSKEY_ERROR', payload: i18n._(passkeyFailed) })
      }
      attempt.finish('failed')
    } finally {
      attempt.finish()
    }
  }

  const setEmail = (email: string) => dispatch({ type: 'SET_EMAIL', payload: email })
  const setOtp = (otp: string) => dispatch({ type: 'SET_OTP', payload: otp })
  const reset = () => {
    if (!operation.cancel()) {
      return false
    }
    dispatch({ type: 'RESET' })
    return true
  }

  return {
    state: { ...state, passkeyPending: state.status === 'passkey' },
    isValidEmail,
    actions: {
      handleSubmit,
      handleResend: () => sendCode(true),
      handleOtpComplete,
      handlePasskeySignIn,
      setEmail,
      setOtp,
      reset,
    },
  }
}
