/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from 'react'
import { borderOffset } from './constants'
import { type GeckoEvent, takeReportedUrl, toPageChange } from './gecko-events'
import type { PreviewNavigation } from './preview-tabs'
import type { SidebarWebviewConfig, SidebarWebviewHandle } from './use-sidebar-webview'

/** A DOM rect in the main webview's page; the native side maps it to the window. */
type GeckoFrame = { x: number; y: number; width: number; height: number }

/** The native dialog texts the glue takes (`gv_set_label` in geckoview_glue.h). */
type GeckoDialogLabel =
  | 'ok'
  | 'cancel'
  | 'yes'
  | 'no'
  | 'signIn'
  | 'username'
  | 'password'
  | 'leavePage'
  | 'stayOnPage'
  | 'beforeUnloadTitle'
  | 'beforeUnloadMessage'
  | 'resend'
  | 'repostTitle'
  | 'repostMessage'
  | 'allow'
  | 'dontAllow'
  | 'cameraAndMicrophoneTitle'
  | 'cameraTitle'
  | 'microphoneTitle'
  | 'locationTitle'

const frameOf = (container: HTMLElement): GeckoFrame => {
  const rect = container.getBoundingClientRect()
  return {
    x: Math.floor(rect.left) + borderOffset,
    y: Math.floor(rect.top),
    width: Math.floor(rect.width) - borderOffset,
    height: Math.floor(rect.height),
  }
}

/**
 * Spike (spikes/gecko-embed-macos): {@link useSidebarWebview}'s contract over a
 * Gecko session instead of a Tauri child webview. Gecko runs in the app's
 * process and its view fills the container, kept in place by a ResizeObserver;
 * the first session starts Gecko.
 *
 * The session opens once `config.url` is set and lives until unmount. A later
 * `url` loads in the same session, unless the page is already there: the page's
 * own navigation comes back through `onPageChange`, and the caller stores it as
 * the new `url`.
 */
export const useSidebarGecko = (
  config: SidebarWebviewConfig | null,
  containerRef: RefObject<HTMLElement | null>,
  hidden = false,
): SidebarWebviewHandle => {
  const { t } = useLingui()
  const [sessionId, setSessionId] = useState<number | null>(null)
  const sessionRef = useRef<Promise<number> | null>(null)
  const url = config?.url
  // Where the session is, so a `url` the page reported isn't loaded again.
  const locationRef = useRef(url)
  // The page's locations that haven't rendered yet (takeReportedUrl).
  const reportedRef = useRef<string[]>([])

  const hasUrl = Boolean(url)
  const readUrl = useEffectEvent(() => url)
  const readOpener = useEffectEvent(() => config?.openerSession ?? null)
  // Gecko leaves the link menu, page dialogs and permission requests to the
  // embedder, which draws them natively; AppKit doesn't translate custom button titles.
  const readLabels = useEffectEvent(() => ({
    openInNewTab: t`Open Link in New Tab`,
    copyLink: t`Copy Link`,
    dialog: {
      ok: t`OK`,
      cancel: t`Cancel`,
      yes: t`Yes`,
      no: t`No`,
      signIn: t`Sign In`,
      username: t`Username`,
      password: t`Password`,
      leavePage: t`Leave Page`,
      stayOnPage: t`Stay on Page`,
      beforeUnloadTitle: t`Leave this page?`,
      beforeUnloadMessage: t`Information you’ve entered may not be saved.`,
      resend: t`Resend`,
      repostTitle: t`Resend information?`,
      repostMessage: t`To show this page, the information you sent before must be sent again, which repeats any action it took, such as a purchase.`,
      allow: t`Allow`,
      dontAllow: t`Don’t Allow`,
      cameraAndMicrophoneTitle: t`Allow this site to use your camera and microphone?`,
      cameraTitle: t`Allow this site to use your camera?`,
      microphoneTitle: t`Allow this site to use your microphone?`,
      locationTitle: t`Allow this site to see your location?`,
    } satisfies Record<GeckoDialogLabel, string>,
  }))
  useEffect(() => {
    const container = containerRef.current
    const initialUrl = readUrl()
    if (!hasUrl || !initialUrl || !container) {
      return
    }
    locationRef.current = initialUrl

    const session = invoke<number>('gecko_open', {
      url: initialUrl,
      frame: frameOf(container),
      labels: readLabels(),
      opener: readOpener(),
    })
    sessionRef.current = session

    let frameRequest: number | undefined
    const updateFrame = () => {
      cancelAnimationFrame(frameRequest ?? 0)
      frameRequest = requestAnimationFrame(async () => {
        await invoke('gecko_set_frame', { id: await session, frame: frameOf(container) })
      })
    }
    const resizeObserver = new ResizeObserver(updateFrame)
    resizeObserver.observe(container)
    const unlistenResize = getCurrentWindow().onResized(updateFrame)

    // A reload of the app's page must not leave the native view behind.
    const closeOnUnload = async () => invoke('gecko_close', { id: await session })
    window.addEventListener('unload', closeOnUnload)

    let isActive = true
    const markOpen = async () => {
      const id = await session
      if (isActive) {
        setSessionId(id)
      }
    }
    markOpen()

    return () => {
      isActive = false
      cancelAnimationFrame(frameRequest ?? 0)
      resizeObserver.disconnect()
      window.removeEventListener('unload', closeOnUnload)
      const cleanup = async () => {
        ;(await unlistenResize)()
        await invoke('gecko_close', { id: await session })
      }
      cleanup()
      sessionRef.current = null
      setSessionId(null)
    }
  }, [hasUrl, containerRef])

  useEffect(() => {
    if (sessionId === null || !url) {
      return
    }
    const laterReports = takeReportedUrl(reportedRef.current, url)
    if (laterReports) {
      reportedRef.current = laterReports
      return
    }
    if (url === locationRef.current) {
      return
    }
    locationRef.current = url
    reportedRef.current = []
    invoke('gecko_load', { id: sessionId, url })
  }, [sessionId, url])

  useEffect(() => {
    if (sessionId === null) {
      return
    }
    invoke('gecko_set_hidden', { id: sessionId, hidden })
  }, [sessionId, hidden])

  const reportPageChange = useEffectEvent((event: GeckoEvent) => {
    if (event.type === 'newtab' && event.id !== null) {
      config?.onOpenInNewTab?.(event.value, event.id)
      return
    }
    const change = toPageChange(event)
    if (!change) {
      return
    }
    if (change.url !== undefined) {
      locationRef.current = change.url
      reportedRef.current.push(change.url)
    }
    config?.onPageChange?.(change)
  })
  useEffect(() => {
    if (sessionId === null) {
      return
    }
    const unlisten = listen<GeckoEvent>('gecko', ({ payload }) => {
      if (payload.id === sessionId) {
        reportPageChange(payload)
      }
    })
    return () => {
      const cleanup = async () => (await unlisten)()
      cleanup()
    }
  }, [sessionId])

  const closeWebview = async () => {
    const session = sessionRef.current
    if (!session) {
      return
    }
    sessionRef.current = null
    await invoke('gecko_close', { id: await session })
    setSessionId(null)
    config?.onClose?.()
  }

  const navigate = async (action: PreviewNavigation) => {
    if (sessionId !== null) {
      await invoke('gecko_navigate', { id: sessionId, action })
    }
  }

  return {
    webview: null,
    isInitialized: sessionId !== null,
    closeWebview,
    navigate,
  }
}
