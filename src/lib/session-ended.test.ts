/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearAuthToken, setAuthToken } from '@/lib/auth-token'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { clearSessionEnded, getSessionEnded, markSessionEnded, useSessionEnded } from './session-ended'

describe('session-ended', () => {
  let originalSettings: ReturnType<typeof useLocalSettingsStore.getState>

  beforeEach(() => {
    originalSettings = useLocalSettingsStore.getState()
    localStorage.clear()
    useLocalSettingsStore.setState({ cloudUrl: 'https://server.example/v1', localMode: false })
  })

  afterEach(() => {
    localStorage.clear()
    useLocalSettingsStore.setState(originalSettings)
  })

  it('is absent until a session ends', () => {
    expect(getSessionEnded()).toBeNull()
  })

  it('keeps the account email across reads', () => {
    markSessionEnded('ada@example.com')

    expect(getSessionEnded()).toEqual({ reason: 'session_expired', email: 'ada@example.com' })
  })

  // The listener records the note before it clears the refused token, so a throw would keep the token.
  it('does not throw when storage is full', () => {
    const realStorage = window.localStorage
    const setItem = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    }
    Object.defineProperty(window, 'localStorage', { configurable: true, value: { setItem } })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})

    try {
      expect(() => markSessionEnded('ada@example.com')).not.toThrow()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: realStorage })
      warn.mockRestore()
    }
  })

  it('works without an email', () => {
    markSessionEnded()

    expect(getSessionEnded()).toEqual({ reason: 'session_expired' })
  })

  it('reads a malformed value as absent', () => {
    localStorage.setItem('thunderbolt_session_ended', '{not json')
    expect(getSessionEnded()).toBeNull()

    localStorage.setItem('thunderbolt_session_ended', JSON.stringify({ reason: 'other' }))
    expect(getSessionEnded()).toBeNull()
  })

  it('is cleared by the next sign-in', () => {
    markSessionEnded('ada@example.com')

    setAuthToken('fresh-token')

    expect(getSessionEnded()).toBeNull()
  })

  it('survives clearing the dead token', () => {
    setAuthToken('dead-token')
    markSessionEnded('ada@example.com')

    clearAuthToken()

    expect(getSessionEnded()).not.toBeNull()
  })

  it('updates subscribers when it is set and cleared', () => {
    const { result } = renderHook(() => useSessionEnded())
    expect(result.current).toBeNull()

    act(() => markSessionEnded('ada@example.com'))
    expect(result.current?.email).toBe('ada@example.com')

    act(() => clearSessionEnded())
    expect(result.current).toBeNull()
  })
})
