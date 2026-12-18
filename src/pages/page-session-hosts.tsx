/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useShowPreview } from '@/content-view/context'
import { notifyMobileSave } from '@/lib/download'
import { useSidebarWebview } from '@/content-view/use-sidebar-webview'
import { SandboxedHtmlFrame } from '@/components/artifact/sandboxed-html-frame'
import { browserController } from '@/browser/browser-controller'
import { createNativePageSession, type NativeDocumentState, type NativePageSession } from '@/browser/native-connection'
import { createDesktopRelay } from '@/browser/native-relay'
import { previewsBlockedByEngine } from '@/lib/browser-panel'
import { isMobile, isTauri, isTauriDesktop } from '@/lib/platform'
import { pageController } from './page-controller'
import { usePageStore, openUrlPage, type PageSession } from './page-store'
import { usePagePlacement } from './use-page-placement'
import { pageObservationSchema } from './page-observation'
import { useLocalAppUrl } from '@/local-apps/use-local-app-url'
import { MobilePageHost } from './mobile-page-host'
import { waitForPagePresentation } from './page-presentation'
import { waitForPageLoad } from './page-load'
import {
  applyArtifactMetrics,
  artifactAddress,
  nativeArtifactDocument,
  shouldReadArtifact,
  watchArtifactMetrics,
} from './native-artifact'
import { parseNativeMetrics } from '@/artifacts/harness-protocol'
import { preservePageFocus } from './preserve-page-focus'

const htmlCapabilities = {
  observe: true,
  selectElement: true,
  navigate: false,
  declaredTools: false,
  screenshot: false,
  pointerInput: 'synthetic',
  keyboardInput: 'synthetic',
} as const
const desktopCapabilities = {
  ...htmlCapabilities,
  navigate: true,
  screenshot: true,
  pointerInput: 'native',
  keyboardInput: 'native',
} as const

const HtmlPageHost = ({ session }: { session: PageSession }) => {
  const showPreview = useShowPreview()
  const source = session.page.source
  const unregister = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => unregister.current?.(), [])
  if (source.kind !== 'html') {
    return null
  }
  return (
    <SandboxedHtmlFrame
      html={source.html}
      title={session.page.title}
      onHeightChange={(height) => {
        if (session.presentation === 'inline' && Math.abs(height - session.height) > 1) {
          usePageStore.getState().update(session.id, { height })
        }
      }}
      onError={(error) => usePageStore.getState().update(session.id, { error })}
      // An inline artifact has no navigation controls, so a link opens the browser panel on that page.
      onOpenLink={(url) => (showPreview ?? openUrlPage)(url)}
      onRequestReady={(request) => {
        unregister.current?.()
        if (!request) {
          unregister.current = undefined
          return
        }
        usePageStore.getState().update(session.id, { painted: true })
        unregister.current = pageController.register(session.id, {
          capabilities: isMobile()
            ? { ...htmlCapabilities, pointerInput: 'none', keyboardInput: 'none' }
            : htmlCapabilities,
          present: (signal) => waitForPagePresentation(session.id, signal),
          snapshot: async () => pageObservationSchema.parse(await request('page/snapshot', {})),
          act: (action) =>
            preservePageFocus(session.id, async () => {
              if ((await request('page/action', action)) !== true) {
                throw new Error('Page interaction failed. Observe the page again.')
              }
            }),
          picker: async (enabled, requestId) => {
            await request('page/picker', { enabled, requestId })
          },
          pollPicker: (requestId) => request('page/pick', { requestId }),
        })
      }}
    />
  )
}

type NativeHostProps = {
  session: PageSession
  visible: boolean
  /** The wrapped document when this session is an artifact, else null. */
  artifact: string | null
  /** The native view could not be created, so the sandboxed iframe should render the page instead. */
  onUnavailable: () => void
}

const DesktopPageHost = ({ session, visible, artifact, onUnavailable }: NativeHostProps) => {
  const showPreview = useShowPreview()
  const ref = useRef<HTMLDivElement>(null)
  const source = session.page.source
  const onLocalError = useCallback(
    (error: string | null) => usePageStore.getState().update(session.id, { error }),
    [session.id],
  )
  const localPreview = useLocalAppUrl(source.kind === 'local-app' ? source.appId : undefined, onLocalError)
  // A website whose own address was a file download stays blank: loading it again would download it again.
  const url =
    source.kind === 'url'
      ? session.downloadedUrl === source.url
        ? 'about:blank'
        : source.url
      : artifact === null
        ? localPreview.url
        : artifactAddress
  // A restarted local server may reuse its port; recreate config to navigate to the new process.
  const config = useMemo(
    () => (url ? (artifact === null ? { url } : { url, html: artifact }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [url, artifact, localPreview.generation],
  )
  const inlineRef = useRef(session.presentation === 'inline')
  inlineRef.current = session.presentation === 'inline'
  const pageSession = useRef<NativePageSession | null>(null)
  // The last state the webview itself reported. The store starts with a placeholder, so it cannot seed a baseline.
  const reportedState = useRef<NativeDocumentState | undefined>(undefined)
  const browser = useSidebarWebview(config, ref, !visible, {
    tabId: session.id,
    // Every state the webview reports reaches the tracker, so a load that React would batch away is still seen.
    onStateChange: (browser) => {
      reportedState.current = { url: browser.url, isLoading: browser.isLoading }
      pageSession.current?.observe(browser)
      usePageStore.getState().update(session.id, { browser })
    },
    // An artifact or an inline page has no navigation controls, so its links open the browser panel; a panel tab is
    // already in it.
    onNewTab: (url) => (artifact !== null || inlineRef.current ? (showPreview ?? openUrlPage)(url) : openUrlPage(url)),
  })
  const label = browser.webview?.label
  const isInline = session.presentation === 'inline'
  // A recreated webview has not reported yet, and the previous one's last state says nothing about it.
  const reportedLabel = useRef(label)
  if (reportedLabel.current !== label) {
    reportedLabel.current = label
    reportedState.current = undefined
  }
  const { isInitialized, navigate, goBack, goForward, reload, stop, present, readState } = browser
  const isArtifact = artifact !== null
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  useEffect(() => {
    usePageStore.getState().update(session.id, { nativeLabel: label })
  }, [session.id, label])
  useEffect(() => {
    if (!label || !isInitialized) {
      return
    }
    // One connection per document, replaced when the page navigates: closing it revokes whatever native input
    // the document still has queued.
    const page = createNativePageSession({
      name: 'Browser page',
      relay: createDesktopRelay(label),
      hostContext: { theme: 'light', locale: 'en', platform: 'desktop' },
      // A session created after the page loaded has no history of its own; seed it with what the webview reported.
      initialState: reportedState.current,
    })
    pageSession.current = page
    const unregister = pageController.register(session.id, {
      capabilities: isArtifact ? { ...desktopCapabilities, navigate: false } : desktopCapabilities,
      present: async (signal) => {
        await waitForPagePresentation(session.id, signal)
        signal?.throwIfAborted()
        await present()
      },
      snapshot: async (screenshot, signal) => {
        await waitForPageLoad(readState, signal)
        await waitForPagePresentation(session.id, signal)
        await present()
        signal?.throwIfAborted()
        const result = await page.request('page/snapshot', { screenshot }, signal)
        const observation = pageObservationSchema.parse(result)
        return isArtifact ? { ...observation, url: artifactAddress } : observation
      },
      navigate: async (navigation, signal) => {
        signal?.throwIfAborted()
        const succeeded = await (navigation.type === 'navigate'
          ? navigate(navigation.url)
          : navigation.type === 'back'
            ? goBack()
            : navigation.type === 'forward'
              ? goForward()
              : navigation.type === 'reload'
                ? reload()
                : stop())
        if (!succeeded) {
          throw new Error('Page navigation failed')
        }
      },
      act: async (action, signal) => {
        signal?.throwIfAborted()
        await page.request('page/action', action, signal)
      },
      picker: async (enabled, requestId) => {
        await page.request('page/picker', { enabled, requestId })
      },
      pollPicker: async (requestId) => {
        const pick = await page.request('page/pick', { requestId })
        // The document's own address would be kilobytes of markup in the composer.
        return isArtifact && pick && typeof pick === 'object' && 'url' in pick
          ? { ...pick, url: artifactAddress }
          : pick
      },
    })
    return () => {
      unregister()
      page.close()
      pageSession.current = null
    }
  }, [label, isInitialized, isArtifact, navigate, goBack, goForward, reload, stop, present, readState, session.id])
  // The iframe harness reports its own height and errors; a native document is read while it is on screen.
  useEffect(() => {
    if (!isArtifact || !isInitialized || !label) {
      return
    }
    return watchArtifactMetrics(
      async () => parseNativeMetrics(await invoke<string>('browser_artifact_metrics', { label })),
      (metrics) => applyArtifactMetrics(session.id, metrics, inlineRef.current),
      () => shouldReadArtifact(session.id, visibleRef.current),
    )
  }, [isArtifact, isInitialized, label, session.id])
  const { downloads } = browser
  const lastDownloadId = useRef(0)
  // A recreated webview numbers its downloads from 1 again, so the old high-water mark would hide them.
  const downloadsLabel = useRef(label)
  if (downloadsLabel.current !== label) {
    downloadsLabel.current = label
    lastDownloadId.current = 0
  }
  useEffect(() => {
    for (const download of downloads ?? []) {
      if (download.id <= lastDownloadId.current) {
        continue
      }
      lastDownloadId.current = download.id
      // The page's own address was a file: loading it again would download it again.
      if (source.kind === 'url' && (download.fromLoad || download.url === source.url)) {
        usePageStore.getState().update(session.id, { downloadedUrl: source.url })
      }
      // The panel reports its own downloads in place; an inline page has no panel, and its notice card is not covered.
      if (download.saved && inlineRef.current) {
        notifyMobileSave({ name: download.name, platform: 'desktop' })
      }
    }
  }, [downloads, source, session.id])
  // An inline page has no address bar or back button, so a link a user clicks opens the browser panel rather than
  // replacing it.
  useEffect(() => {
    if (!label || !isInitialized || isArtifact) {
      return
    }
    invoke('browser_set_inline_links', { label, enabled: isInline }).catch(console.error)
  }, [label, isInitialized, isArtifact, isInline])
  // Creation failed before the document ever showed: let the sandboxed iframe render it as it did before.
  useEffect(() => {
    if (isArtifact && browser.error && !isInitialized) {
      onUnavailable()
    }
  }, [isArtifact, browser.error, isInitialized, onUnavailable])
  useEffect(() => {
    usePageStore.getState().update(session.id, { error: browser.error })
  }, [session.id, browser.error])
  return <div ref={ref} className="h-full w-full" />
}

const PageSessionHost = ({ session, active }: { session: PageSession; active: boolean }) => {
  const placement = usePagePlacement(session, active)
  const source = session.page.source
  // Web renders an artifact in a sandboxed iframe; Tauri renders it in a native webview when it fits one.
  // A desktop engine that cannot host previews (Linux, or one past its security updates) never creates the
  // webview, so it keeps the iframe rather than waiting on a native page that will not appear.
  const nativeArtifacts = isTauri() && !(isTauriDesktop() && previewsBlockedByEngine())
  const wrapped = useMemo(
    () => (nativeArtifacts && source.kind === 'html' ? nativeArtifactDocument(source.html, session.id) : null),
    [nativeArtifacts, source, session.id],
  )
  const [nativeFailed, setNativeFailed] = useState(false)
  const onUnavailable = useCallback(() => setNativeFailed(true), [])
  const artifact = nativeFailed ? null : wrapped
  const style: CSSProperties = {
    position: 'fixed',
    left: placement.x,
    top: placement.y,
    width: placement.width,
    height: placement.height,
    clipPath: placement.clip,
    visibility: placement.visible ? 'visible' : 'hidden',
    pointerEvents: placement.visible ? 'auto' : 'none',
    zIndex: session.presentation === 'inline' ? 10 : 30,
  }
  const nativePage = source.kind !== 'html' || artifact !== null
  if (nativePage && !isTauri()) {
    return null
  }
  return (
    <div data-page-host={session.id} aria-hidden={!placement.visible} inert={!placement.visible} style={style}>
      {!nativePage ? (
        <HtmlPageHost session={session} />
      ) : isTauriDesktop() ? (
        <DesktopPageHost
          session={session}
          visible={placement.visible}
          artifact={artifact}
          onUnavailable={onUnavailable}
        />
      ) : (
        <MobilePageHost
          session={session}
          visible={placement.visible}
          artifact={artifact}
          onUnavailable={onUnavailable}
        />
      )}
    </div>
  )
}

/** Permanent renderer owners sit outside route and sidebar trees so presentation cannot reload a page. */
export const PageSessionHosts = () => {
  const sessions = usePageStore((state) => state.sessions)
  const activeId = usePageStore((state) => state.activeId)
  useEffect(
    () =>
      browserController.registerPanel({
        listTabs: () =>
          usePageStore.getState().sessions.map((session) => ({
            id: session.id,
            url: session.browser.url,
            title: session.browser.title,
            isLoading: session.browser.isLoading,
            active: usePageStore.getState().activeId === session.id,
          })),
      }),
    [],
  )
  return (
    <>
      {sessions.map((session) => (
        <PageSessionHost
          key={session.id}
          session={session}
          active={session.presentation === 'inline' || session.id === activeId}
        />
      ))}
    </>
  )
}
