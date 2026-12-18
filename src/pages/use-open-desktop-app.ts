/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useRef, useState } from 'react'

/** How long the page has to lose focus after a launch attempt before we treat the launch as failed. */
export const launchTimeoutMs = 1500

/**
 * `idle`: nothing attempted, or the page lost focus (which usually means the app opened).
 * `launching`: waiting on the focus signal.
 * `failed`: the page kept focus, so the app probably is not installed. A page cannot know for sure,
 * and a later blur still clears it, because a browser prompt may have been waiting for the user.
 */
export type DesktopLaunchState = 'idle' | 'launching' | 'failed'

const navigateTo = (link: string) => {
  window.location.href = link
}

/**
 * Launches the desktop app through its custom URL scheme, the way Slack and Zoom do, and guesses
 * whether it worked. Browsers expose no success signal for a scheme launch, so the only evidence is
 * the page losing focus or becoming hidden while the OS (or the browser's own prompt) takes over.
 * The result is never reported as a success, only as "probably failed".
 */
export const useOpenDesktopApp = (link: string, navigate: (link: string) => void = navigateTo) => {
  const [state, setState] = useState<DesktopLaunchState>('idle')
  const cancelRef = useRef<(() => void) | null>(null)

  // Unmounting mid-attempt must drop the listeners and the timer.
  useEffect(() => () => cancelRef.current?.(), [])

  const open = () => {
    cancelRef.current?.()
    setState('launching')

    const finish = (next: DesktopLaunchState) => {
      cancelRef.current?.()
      setState(next)
    }
    const onBlur = () => finish('idle')
    const onVisibility = () => document.visibilityState === 'hidden' && finish('idle')
    // Time out without dropping the listeners: the browser's own "Open Thunderbolt?" prompt can sit
    // unanswered past the timeout, and the page only blurs once the user accepts it.
    const timer = window.setTimeout(() => setState('failed'), launchTimeoutMs)

    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    cancelRef.current = () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      cancelRef.current = null
    }

    navigate(link)
  }

  return { state, open }
}
