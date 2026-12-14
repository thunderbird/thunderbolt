/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from 'react'
import { borderOffset } from './constants'
import { type GeckoEvent, toPageChange } from './gecko-events'
import type { PreviewNavigation } from './preview-tabs'
import type { SidebarWebviewConfig, SidebarWebviewHandle } from './use-sidebar-webview'

/** A DOM rect in the main webview's page; the native side maps it to the window. */
type GeckoFrame = { x: number; y: number; width: number; height: number }

/** The native dialog texts the glue takes (`gv_set_label` in spikes/tauri3-gecko-runtime/runtime/glue/geckoview_glue.h). */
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

/** The container's frame for Gecko's view, inside the pane's left border. */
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
 * Spike (spikes/tauri3-gecko-runtime): {@link useSidebarWebview}'s contract
 * over a preview webview the app builds natively (`src-tauri/src/preview.rs`),
 * which reports its page as `preview` events. On the Gecko runtime it runs in
 * the web helper; its view fills the container, kept in place by a
 * ResizeObserver.
 *
 * The session opens once `config.url` is set and lives until unmount. The
 * page's own navigation comes back through `onPageChange`, and the caller
 * stores it as the new `url` without loading it again; a new
 * `config.loadRequest` loads `url` in the same session.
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
  const loadRequest = config?.loadRequest
  // The last load request the session has, so each one loads once.
  const loadedRequestRef = useRef(loadRequest)

  const hasUrl = Boolean(url)
  const readUrl = useEffectEvent(() => url)
  const readLoadRequest = useEffectEvent(() => loadRequest)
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
  const reportPageChange = useEffectEvent((event: GeckoEvent) => {
    if (event.type === 'newtab') {
      config?.onOpenInNewTab?.(event.value)
      return
    }
    const change = toPageChange(event)
    if (!change) {
      return
    }
    config?.onPageChange?.(change)
  })
  useEffect(() => {
    const container = containerRef.current
    const initialUrl = readUrl()
    if (!hasUrl || !initialUrl || !container) {
      return
    }
    // The session opens on the address the user entered.
    loadedRequestRef.current = readLoadRequest()

    let isActive = true
    // Subscribed before the page opens, since a fast redirect or failed load can report
    // before `preview_open` returns; reports are held until the session's id is known.
    let openedId: number | null = null
    const earlyEvents: GeckoEvent[] = []
    const unlistenPreview = listen<GeckoEvent>('preview', ({ payload }) => {
      if (openedId === null) {
        earlyEvents.push(payload)
      } else if (isActive && payload.id === openedId) {
        reportPageChange(payload)
      }
    })
    const open = async () => {
      await unlistenPreview
      return invoke<number>('preview_open', {
        url: initialUrl,
        frame: frameOf(container),
        labels: readLabels(),
      })
    }
    const session = open()
    sessionRef.current = session

    let frameRequest: number | undefined
    const updateFrame = () => {
      cancelAnimationFrame(frameRequest ?? 0)
      frameRequest = requestAnimationFrame(async () => {
        await invoke('preview_set_frame', { id: await session, frame: frameOf(container) })
      })
    }
    const resizeObserver = new ResizeObserver(updateFrame)
    resizeObserver.observe(container)
    const unlistenResize = getCurrentWindow().onResized(updateFrame)

    // A reload of the app's page must not leave the native view behind.
    const closeOnUnload = async () => invoke('preview_close', { id: await session })
    window.addEventListener('unload', closeOnUnload)

    const markOpen = async () => {
      const id = await session
      if (!isActive) {
        return
      }
      openedId = id
      earlyEvents.filter((event) => event.id === id).forEach(reportPageChange)
      earlyEvents.length = 0
      setSessionId(id)
    }
    markOpen()

    return () => {
      isActive = false
      cancelAnimationFrame(frameRequest ?? 0)
      resizeObserver.disconnect()
      window.removeEventListener('unload', closeOnUnload)
      const cleanup = async () => {
        ;(await unlistenPreview)()
        ;(await unlistenResize)()
        await invoke('preview_close', { id: await session })
      }
      cleanup()
      sessionRef.current = null
      setSessionId(null)
    }
  }, [hasUrl, containerRef])

  useEffect(() => {
    const requestedUrl = readUrl()
    if (sessionId === null || !requestedUrl || loadRequest === loadedRequestRef.current) {
      return
    }
    loadedRequestRef.current = loadRequest
    invoke('preview_load', { id: sessionId, url: requestedUrl })
  }, [sessionId, loadRequest])

  useEffect(() => {
    if (sessionId === null) {
      return
    }
    invoke('preview_set_hidden', { id: sessionId, hidden })
  }, [sessionId, hidden])

  const closeWebview = async () => {
    const session = sessionRef.current
    if (!session) {
      return
    }
    sessionRef.current = null
    await invoke('preview_close', { id: await session })
    setSessionId(null)
    config?.onClose?.()
  }

  const navigate = async (action: PreviewNavigation) => {
    if (sessionId !== null) {
      await invoke('preview_navigate', { id: sessionId, action })
    }
  }

  return {
    webview: null,
    isInitialized: sessionId !== null,
    closeWebview,
    navigate,
  }
}
