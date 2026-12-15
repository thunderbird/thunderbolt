/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { LogicalPosition, LogicalSize } from '@tauri-apps/api/dpi'
import { Webview, type WebviewOptions } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { previewsBlockedByEngine } from '@/lib/browser-panel'
import { borderOffset, coordinateOffset } from './constants'
import type { PreviewNavigation, PreviewPageChange } from './preview-tabs'
import { useSidebarGecko } from './use-sidebar-gecko'

export type SidebarWebviewConfig = {
  url: string
  /**
   * Changes each time the user enters an address, so `url` loads again even when it is unchanged
   * (`PreviewTab.loadRequest`). Gecko loads it in the same session; a Tauri webview is rebuilt on it.
   */
  loadRequest?: number
  onClose?: () => void
  /** The page navigated or retitled itself. Only Gecko reports this; a Tauri child webview can't. */
  onPageChange?: (change: PreviewPageChange) => void
  /**
   * The page asked to open a link in a new tab (Command-click, middle click, the link menu, target=_blank,
   * window.open). Gecko only. The page chose `url`, so it is untrusted.
   */
  onOpenInNewTab?: (url: string) => void
}

export type SidebarWebviewHandle = {
  webview: Webview | null
  isInitialized: boolean
  closeWebview: () => Promise<void>
  /** Goes back, forward, reloads or stops the page. Gecko only; see {@link previewReportsNavigation}. */
  navigate?: (action: PreviewNavigation) => Promise<void>
}

/**
 * Whether the engine reports the page's history, loading and security and
 * takes {@link SidebarWebviewHandle.navigate}. Gecko does. A Tauri child webview
 * reports none of it, so the preview shows no toolbar for it.
 */
export const previewReportsNavigation = import.meta.env.VITE_BROWSER_ENGINE === 'gecko'

/** The preview as a Tauri child webview filling `containerRef`, the shipping implementation. */
const useTauriSidebarWebview = (
  config: SidebarWebviewConfig | null,
  containerRef: RefObject<HTMLElement | null>,
  hidden = false,
): SidebarWebviewHandle => {
  const [isInitialized, setIsInitialized] = useState(false)
  const webviewRef = useRef<Webview | null>(null)
  const closingWebviewRef = useRef<Webview | null>(null)
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const resizeObserverRef = useRef<ResizeObserver | undefined>(undefined)
  const animationFrameRef = useRef<number | undefined>(undefined)
  const windowRef = useRef<ReturnType<typeof getCurrentWindow> | null>(null)
  const unloadListenerRegisteredRef = useRef<boolean>(false)

  const url = config?.url
  // A Tauri webview can't be told to navigate from here, so a new load request rebuilds it at `url`.
  const loadRequest = config?.loadRequest
  useEffect(() => {
    if (!url || !containerRef.current) {
      return
    }
    // Linux (WebKitGTK cannot tell which frame sent an IPC message) and engines past their security
    // updates send external pages to the browser; the native navigation guard enforces the same rule
    // and keeps app content out of every preview.
    if (previewsBlockedByEngine()) {
      return
    }

    let webview: Webview | null = null
    let isActive = true
    let unlistenResize: (() => void) | null = null
    let unlistenMove: (() => void) | null = null

    const updateWebviewPosition = async () => {
      // Use ref instead of local variable to get current state
      const currentWebview = webviewRef.current
      if (!currentWebview || !containerRef.current || !isActive) {
        return
      }

      const rect = containerRef.current.getBoundingClientRect()

      const webviewTop = Math.floor(rect.top) + coordinateOffset
      const webviewHeight = Math.floor(rect.height)

      try {
        await currentWebview.setPosition(new LogicalPosition(Math.floor(rect.left) + borderOffset, webviewTop))
        if (!isActive || webviewRef.current !== currentWebview) {
          return
        }
        await currentWebview.setSize(new LogicalSize(Math.floor(rect.width) - borderOffset, webviewHeight))
      } catch (error) {
        // Silently ignore errors if webview was closed
        if (isActive && webviewRef.current) {
          console.error('Failed to update webview position/size:', error)
        }
      }
    }

    const requestPositionUpdate = () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current)
      }
      animationFrameRef.current = requestAnimationFrame(() => {
        updateWebviewPosition()
      })
    }

    // Handle page unload (refresh/navigation) - close webview immediately
    // Note: Tauri requires 'unload' instead of 'beforeunload' for reliable cleanup
    const handleUnload = () => {
      // Use ref to ensure we have the latest webview instance
      if (webviewRef.current) {
        // Close synchronously to ensure it happens before page unloads
        webviewRef.current.close().catch(console.error)
      }
    }

    const initWebview = async () => {
      try {
        windowRef.current = getCurrentWindow()
        const container = containerRef.current
        if (!container || !isActive) {
          return
        }

        // Wait for layout to fully settle before measuring
        await new Promise((resolve) => requestAnimationFrame(resolve))

        if (!isActive || !containerRef.current) {
          return
        }

        // Get container position relative to viewport
        const rect = containerRef.current.getBoundingClientRect()

        const webviewTop = Math.floor(rect.top) + coordinateOffset
        const webviewHeight = Math.floor(rect.height)

        const webviewOptions: WebviewOptions = {
          url,
          x: Math.floor(rect.left) + borderOffset,
          y: webviewTop,
          width: Math.floor(rect.width) - borderOffset,
          height: webviewHeight,
          incognito: true, // Use incognito mode for privacy and to prevent keychain access for WebCrypto API
        }

        const webviewLabel = `sidebar-webview-${crypto.randomUUID()}`
        webview = new Webview(windowRef.current, webviewLabel, webviewOptions)

        webview.once('tauri://error', (error) => {
          console.error('Webview creation error:', error)
        })

        if (!isActive) {
          // Component unmounted while we were creating the webview
          webview.close().catch(console.error)
          return
        }

        webviewRef.current = webview
        setIsInitialized(true)

        // If hidden was set before the webview finished initializing, hide it now
        if (hiddenRef.current) {
          webview.hide().catch(console.error)
        }

        // Add unload listener AFTER webview is successfully created
        window.addEventListener('unload', handleUnload)
        unloadListenerRegisteredRef.current = true

        // Set up ResizeObserver to track container size changes
        resizeObserverRef.current = new ResizeObserver(() => {
          requestPositionUpdate()
        })

        if (container) {
          resizeObserverRef.current.observe(container)
        }

        // Listen for window resize events
        unlistenResize = await windowRef.current.onResized(() => {
          requestPositionUpdate()
        })

        if (!isActive) {
          unlistenResize()
          return
        }

        // Listen for window move events
        unlistenMove = await windowRef.current.onMoved(() => {
          requestPositionUpdate()
        })
        if (!isActive) {
          unlistenMove()
        }
      } catch (error) {
        console.error('Failed to initialize sidebar webview:', error)
      }
    }

    initWebview()

    // Cleanup when component unmounts OR page navigates/refreshes
    const cleanupWebview = () => {
      isActive = false

      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = undefined
      }
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect()
      }
      if (unlistenResize) {
        unlistenResize()
      }
      if (unlistenMove) {
        unlistenMove()
      }
      // Only close if not already closed by closeWebview()
      if (webview && webviewRef.current === webview && closingWebviewRef.current !== webview) {
        webview.close().catch(console.error)
      }
      webviewRef.current = null
      setIsInitialized(false)
    }

    return () => {
      if (unloadListenerRegisteredRef.current) {
        window.removeEventListener('unload', handleUnload)
        unloadListenerRegisteredRef.current = false
      }
      cleanupWebview()
    }
  }, [url, loadRequest, containerRef])

  // Hide/show the native webview when overlaid by DOM elements (e.g. dialogs)
  useEffect(() => {
    const webview = webviewRef.current
    if (!webview) {
      return
    }

    if (hidden) {
      webview.hide().catch(console.error)
    } else {
      webview.show().catch(console.error)
    }
  }, [hidden])

  const closeWebview = async () => {
    const closing = webviewRef.current
    if (!closing || closingWebviewRef.current === closing) {
      return
    }
    closingWebviewRef.current = closing
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = undefined
    }
    try {
      await closing.close()
      // Closing an older URL must not clear or dismiss its replacement.
      if (webviewRef.current === closing) {
        webviewRef.current = null
        setIsInitialized(false)
        config?.onClose?.()
      }
    } catch (error) {
      console.error('Error closing webview:', error)
    } finally {
      if (closingWebviewRef.current === closing) {
        closingWebviewRef.current = null
      }
    }
  }

  return {
    webview: webviewRef.current,
    isInitialized,
    closeWebview,
  }
}

/**
 * Hook to manage a single webview positioned in a sidebar container
 *
 * This tracks the container element and creates a webview that fills it.
 * The webview automatically resizes when the sidebar dimensions change and
 * repositions when the window moves. With `VITE_BROWSER_ENGINE=gecko` (the
 * spikes/tauri3-gecko-runtime build) it is built natively and reports its page
 * (`src-tauri/src/preview.rs`).
 */
export const useSidebarWebview = previewReportsNavigation ? useSidebarGecko : useTauriSidebarWebview
