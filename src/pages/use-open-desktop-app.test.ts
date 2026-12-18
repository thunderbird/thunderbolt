/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { act, renderHook } from '@testing-library/react'
import { getClock } from '@/testing-library'
import { launchTimeoutMs, useOpenDesktopApp } from './use-open-desktop-app'

const link = 'thunderbolt://chat/new'

describe('useOpenDesktopApp', () => {
  it('navigates to the scheme link and waits for a focus signal', () => {
    const navigate = mock(() => {})
    const { result } = renderHook(() => useOpenDesktopApp(link, navigate))
    act(() => result.current.open())
    expect(navigate).toHaveBeenCalledWith(link)
    expect(result.current.state).toBe('launching')
  })

  it('reports a probable failure when the page keeps focus', async () => {
    const { result } = renderHook(() =>
      useOpenDesktopApp(
        link,
        mock(() => {}),
      ),
    )
    act(() => result.current.open())
    await act(async () => {
      await getClock().tickAsync(launchTimeoutMs)
    })
    expect(result.current.state).toBe('failed')
  })

  it('clears the failed state when the window blurs after the timeout, as a browser prompt gets accepted', async () => {
    const { result } = renderHook(() =>
      useOpenDesktopApp(
        link,
        mock(() => {}),
      ),
    )
    act(() => result.current.open())
    await act(async () => {
      await getClock().tickAsync(launchTimeoutMs)
    })
    expect(result.current.state).toBe('failed')
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(result.current.state).toBe('idle')
  })

  it('goes back to idle, never failed, when the window loses focus', async () => {
    const { result } = renderHook(() =>
      useOpenDesktopApp(
        link,
        mock(() => {}),
      ),
    )
    act(() => result.current.open())
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(result.current.state).toBe('idle')
    await act(async () => {
      await getClock().tickAsync(launchTimeoutMs * 2)
    })
    expect(result.current.state).toBe('idle')
  })

  it('treats a hidden page as a launch signal', async () => {
    const { result } = renderHook(() =>
      useOpenDesktopApp(
        link,
        mock(() => {}),
      ),
    )
    act(() => result.current.open())
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    // Drop the own property so the prototype getter shows through again.
    delete (document as { visibilityState?: string }).visibilityState
    expect(result.current.state).toBe('idle')
  })

  it('cleans up its timer when unmounted mid-attempt', async () => {
    const { result, unmount } = renderHook(() =>
      useOpenDesktopApp(
        link,
        mock(() => {}),
      ),
    )
    act(() => result.current.open())
    unmount()
    await getClock().tickAsync(launchTimeoutMs * 2)
    expect(getClock().countTimers()).toBe(0)
  })
})
