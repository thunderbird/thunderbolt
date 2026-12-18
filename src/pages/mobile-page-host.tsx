/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import { createNativePageSession, type NativePageSession } from '@/browser/native-connection'
import { mobilePage, measureMobilePage } from './adapters/mobile-page'
import { createMobileRelay } from './adapters/mobile-relay'
import { pageController } from './page-controller'
import { waitForPagePresentation } from './page-presentation'
import { waitForPageLoad } from './page-load'
import { applyArtifactMetrics, artifactAddress, shouldReadArtifact, watchArtifactMetrics } from './native-artifact'
import { isIosPlatform } from '@/lib/platform'
import { pageObservationSchema } from './page-observation'
import { useShowPreview } from '@/content-view/context'
import { openUrlPage, usePageStore, type PageSession } from './page-store'
import { useDownloadNotices } from './use-download-notices'

const capabilities = {
  observe: true,
  selectElement: true,
  navigate: true,
  declaredTools: false,
  screenshot: false,
  pointerInput: 'synthetic',
  keyboardInput: 'synthetic',
} as const
/** An artifact is a static document: it stays observable but takes no input. */
const artifactCapabilities = { ...capabilities, navigate: false, pointerInput: 'none', keyboardInput: 'none' } as const

/** Own one mobile webview for a session, independent of its inline/sidebar/expanded placement. */
export const MobilePageHost = ({
  session,
  visible,
  artifact,
  onUnavailable,
}: {
  session: PageSession
  visible: boolean
  /** The wrapped document when this session is an artifact, else null. */
  artifact: string | null
  /** The native view could not be created, so the sandboxed iframe should render the page instead. */
  onUnavailable: () => void
}) => {
  const viewport = useRef<HTMLDivElement>(null)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const updatePresentation = useRef<(() => void) | null>(null)
  const updateInlineLinks = useRef<(() => void) | null>(null)
  const showPreview = useShowPreview()
  const showPreviewRef = useRef(showPreview)
  showPreviewRef.current = showPreview
  // Moving between placements must never recreate the native view, so the effect reads this rather than depending on it.
  const presentationRef = useRef(session.presentation)
  presentationRef.current = session.presentation
  const source = session.page.source
  const initialUrl = source.kind === 'url' ? source.url : null
  // A page whose own address was a file opens blank when its view is recreated, or it would download again. Read when
  // the view is created, so noting the download does not recreate the view that just made it.
  const downloadedUrl = useRef(session.downloadedUrl)
  downloadedUrl.current = session.downloadedUrl
  const viewGeneration = useRef(0)
  useDownloadNotices({
    session,
    downloads: session.browser.downloads,
    resetKey: viewGeneration.current,
    inline: session.presentation === 'inline',
    platform: isIosPlatform() ? 'ios' : 'android',
  })
  const onUnavailableRef = useRef(onUnavailable)
  onUnavailableRef.current = onUnavailable

  useEffect(() => {
    const opening =
      artifact !== null
        ? ({ kind: 'artifact', html: artifact } as const)
        : initialUrl !== null
          ? ({ kind: 'url', url: downloadedUrl.current === initialUrl ? 'about:blank' : initialUrl } as const)
          : null
    if (!opening || !viewport.current) {
      usePageStore.getState().update(session.id, { error: 'Local apps are available on their owning desktop device.' })
      return
    }
    const element = viewport.current
    viewGeneration.current += 1
    const label = `page-${crypto.randomUUID()}`
    let active = true
    let created = false
    let revision = 0
    let blank = opening.kind === 'url' && opening.url === 'about:blank'
    let frame: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let unregister: (() => void) | undefined
    let pageSession: NativePageSession | undefined
    let stopMetrics: (() => void) | undefined
    let unlisten: (() => void) | undefined
    let presentation = Promise.resolve()
    const report = (error: unknown) => {
      if (active) {
        usePageStore.getState().update(session.id, { error: String(error) })
      }
    }
    const present = (strict = false): Promise<void> => {
      if (!active || !created) {
        return strict ? Promise.reject(new Error('Mobile page is not ready')) : Promise.resolve()
      }
      const pending = presentation.then(async () => {
        if (!active) {
          return
        }
        const bounds = measureMobilePage(element)
        const clip = bounds.clip
        const drawable = !clip || (clip.left + clip.right < bounds.width && clip.top + clip.bottom < bounds.height)
        await mobilePage.present(label, bounds, visibleRef.current && !blank && drawable)
      })
      presentation = pending.catch(report)
      return strict ? pending : presentation
    }
    const schedule = () => {
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
      frame = requestAnimationFrame(() => {
        frame = undefined
        present()
      })
    }
    updatePresentation.current = schedule
    // A website's links open the panel only while it sits inline; an artifact's always do, natively.
    updateInlineLinks.current = () => {
      if (created && artifact === null) {
        mobilePage.setInlineLinks(label, presentationRef.current === 'inline').catch(console.error)
      }
    }
    // The native error is only written when it changes, so a runtime error reported by the artifact's metrics
    // (which lands in the same session field) survives the next successful state read.
    let lastNativeError: string | null = null
    const refresh = async () => {
      const requestedRevision = ++revision
      const { error, ...browser } = await mobilePage.state(label)
      if (!active || requestedRevision !== revision) {
        return
      }
      const wasBlank = blank
      blank = browser.url === 'about:blank'
      pageSession?.observe(browser)
      const nativeError = error ?? null
      usePageStore
        .getState()
        .update(session.id, nativeError === lastNativeError ? { browser } : { browser, error: nativeError })
      lastNativeError = nativeError
      if (wasBlank !== blank) {
        await present()
      }
      return { ...browser, error }
    }
    const poll = async () => {
      try {
        await refresh()
      } catch (error) {
        report(error)
      }
      if (active) {
        timer = setTimeout(poll, visibleRef.current ? 500 : 1500)
      }
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    const mutation = new MutationObserver(schedule)
    const host = element.closest<HTMLElement>('[data-page-host]')
    if (host) {
      mutation.observe(host, { attributes: true, attributeFilter: ['style'] })
    }
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)

    const initialize = async () => {
      try {
        const availability = await mobilePage.capabilities()
        if (!active) {
          return
        }
        if (!availability.available) {
          throw new Error('Update Android System WebView to open pages with isolated storage.')
        }
        const off = await listen<{ label: string; url: string }>('browser-new-tab', (event) => {
          if (active && event.payload.label === label) {
            // An artifact or an inline page has no navigation controls, so its links open the browser panel; a panel
            // tab is already in it.
            const open = artifact !== null || presentationRef.current === 'inline' ? showPreviewRef.current : undefined
            ;(open ?? openUrlPage)(event.payload.url)
          }
        })
        if (!active) {
          off()
          return
        }
        unlisten = off
        await (opening.kind === 'artifact'
          ? mobilePage.createArtifact(label, opening.html, measureMobilePage(element), true)
          : mobilePage.create(label, opening.url, measureMobilePage(element), true))
        created = true
        updateInlineLinks.current?.()
        if (!active) {
          await mobilePage.close(label)
          return
        }
        const page = createNativePageSession({
          name: 'Browser page',
          relay: createMobileRelay(label),
          hostContext: { theme: 'light', locale: 'en', platform: isIosPlatform() ? 'ios' : 'android' },
        })
        pageSession = page
        const unregisterAdapter = pageController.register(session.id, {
          capabilities: artifact === null ? capabilities : artifactCapabilities,
          present: async (signal) => {
            await waitForPagePresentation(session.id, signal)
            signal?.throwIfAborted()
            await present(true)
          },
          snapshot: async (screenshot, signal) => {
            signal?.throwIfAborted()
            if (screenshot) {
              throw new Error('Screenshots are unavailable for mobile pages.')
            }
            await waitForPageLoad(refresh, signal)
            await waitForPagePresentation(session.id, signal)
            await present(true)
            signal?.throwIfAborted()
            const result = pageObservationSchema.parse(await page.request('page/snapshot', {}, signal))
            return artifact === null ? result : { ...result, url: artifactAddress }
          },
          navigate: async (navigation, signal) => {
            signal?.throwIfAborted()
            revision += 1
            if (navigation.type === 'navigate') {
              await mobilePage.navigate(label, navigation.url)
            } else {
              await mobilePage.action(label, navigation.type)
            }
            await refresh()
          },
          act: async (action, signal) => {
            signal?.throwIfAborted()
            // A page that navigates mid-gesture takes the new document's refs with it; the native call fails on a stale ref.
            revision += 1
            await page.request('page/action', action, signal)
            signal?.throwIfAborted()
            await refresh()
          },
          picker: async (enabled, requestId) => {
            await page.request('page/picker', { enabled, requestId })
          },
          pollPicker: async (requestId) => {
            const pick = await page.request('page/pick', { requestId })
            return artifact !== null && pick && typeof pick === 'object' && 'url' in pick
              ? { ...pick, url: artifactAddress }
              : pick
          },
        })
        unregister = () => {
          unregisterAdapter()
          page.close()
        }
        // A new view is sized by its first present, and a page laid out before that (a `100vh` layout above all) reads
        // as whatever the view happened to be. Reading starts once it has its real size.
        await present()
        if (!active) {
          return
        }
        // The iframe harness reports its own height and errors; a native document is read while it is on screen.
        if (artifact !== null) {
          stopMetrics = watchArtifactMetrics(
            () => mobilePage.measure(label),
            (metrics) => applyArtifactMetrics(session.id, metrics, presentationRef.current === 'inline'),
            () => shouldReadArtifact(session.id, visibleRef.current),
          )
        }
        await poll()
      } catch (error) {
        // Before the view exists the iframe can still render the artifact, as it did before native views.
        if (artifact !== null && !created) {
          onUnavailableRef.current()
          return
        }
        report(error)
      }
    }
    void initialize()
    return () => {
      active = false
      unregister?.()
      stopMetrics?.()
      unlisten?.()
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
      clearTimeout(timer)
      resize.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
      updatePresentation.current = null
      updateInlineLinks.current = null
      if (created) {
        void mobilePage.close(label).catch(console.error)
      }
    }
  }, [session.id, initialUrl, artifact])

  useEffect(() => {
    updatePresentation.current?.()
  }, [visible])
  useEffect(() => {
    updateInlineLinks.current?.()
  }, [session.presentation])
  return <div ref={viewport} className="h-full w-full" />
}
