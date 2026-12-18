/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createArtifactConnection, requestArtifactPage } from '@/artifacts/connection'
import { clampArtifactHeight } from '@/artifacts/constants'
import { formatHarnessError, wrapArtifactHtml, wrapArtifactPreviewHtml } from '@/artifacts/harness'
import { getArtifactHostContext } from '@/artifacts/host-context'

import { cn } from '@/lib/utils'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'

/** Height used before the page reports its own. */
const defaultAutoHeightPx = 400

export type SandboxedHtmlFrameProps = {
  /** Complete, self-contained HTML document to render. */
  html: string
  /** Accessible title for the iframe. */
  title: string
  className?: string
  /**
   * Whether the page's own scripts may run. Defaults to `true`. Set `false` for a
   * live streaming preview so incomplete/complete JS never executes (no hangs, no
   * spurious errors) — only HTML/CSS render. No harness is injected in that mode.
   */
  allowScripts?: boolean
  /**
   * Size the iframe to its content's height (reported by the harness) instead of
   * filling its container — so a tall artifact grows the card rather than scrolling
   * inside a fixed frame (which would trap the page scroll). Needs `allowScripts`.
   */
  autoHeight?: boolean
  /** Fired once the page has completed the ESP handshake and loaded (its first size report). */
  onReady?: () => void
  onHeightChange?: (height: number) => void
  /** The user clicked a web link; the sandbox cannot follow it, so the host decides where it opens. */
  onOpenLink?: (url: string) => void
  onRequestReady?: (request: ((method: string, params: unknown) => Promise<unknown>) | null) => void
  /** Fired if the page reports a runtime error (including after load, during use). */
  onError?: (error: string) => void
}

/**
 * Renders agent-authored HTML inside a sandboxed iframe (`allow-scripts`, and
 * deliberately no `allow-same-origin`, so it cannot reach the parent's DOM,
 * cookies, or storage). The HTML is wrapped with the same harness used for
 * verification, so a page that throws during use is surfaced via `onError` —
 * and what we show is exactly what we verified. Shared by the inline and
 * side-panel artifact views.
 */
export const SandboxedHtmlFrame = ({
  html,
  title,
  className,
  allowScripts = true,
  autoHeight = false,
  onReady,
  onHeightChange,
  onRequestReady,
  onError,
  onOpenLink,
}: SandboxedHtmlFrameProps) => {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // WindowProxy identity survives iframe navigation. Rotate the nonce and the ESP session id with each
  // document so queued messages from its predecessor cannot initialize this one.
  const newDocument = () => ({ html, allowScripts, nonce: crypto.randomUUID(), sessionId: crypto.randomUUID() })
  const [renderedDocument, setDocument] = useState(newDocument)
  if (renderedDocument.html !== html || renderedDocument.allowScripts !== allowScripts) {
    setDocument(newDocument())
  }
  const { nonce, sessionId } = renderedDocument
  // Scripts on: wrap with the harness. Scripts off (streaming preview): still inject the
  // offline CSP so the preview can't beacon out via a subresource before verification.
  const srcDoc = useMemo(
    () => (allowScripts ? wrapArtifactHtml(html, nonce, sessionId) : wrapArtifactPreviewHtml(html)),
    [html, nonce, sessionId, allowScripts],
  )
  const [contentHeight, setContentHeight] = useState<number | null>(null)
  // Reset the measured height at each reload boundary (new document): without this a
  // streaming→active swap or a document change keeps the previous artifact's height until a fresh
  // `ui/notifications/size-changed` arrives, leaving dead space or clipping. Adjusting state during render (per
  // the React docs' "storing information from previous renders") beats an effect for a pure reset.
  const lastSrcDocRef = useRef(srcDoc)
  if (lastSrcDocRef.current !== srcDoc) {
    lastSrcDocRef.current = srcDoc
    setContentHeight(null)
  }

  // Keep the latest callbacks in refs so the message subscription is set up once
  // per document, not re-subscribed on every parent render.
  const heightCallback = useRef(onHeightChange)
  heightCallback.current = onHeightChange
  const requestCallback = useRef(onRequestReady)
  requestCallback.current = onRequestReady
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onOpenLinkRef = useRef(onOpenLink)
  onOpenLinkRef.current = onOpenLink

  // The first srcdoc script bootstraps its channel before load. Subscribe during
  // commit, before the browser can run that script, rather than in a passive effect.
  useLayoutEffect(() => {
    // The handshake happens before the page runs, so a handle offered at that point could observe a
    // half-parsed document. The first size report follows `load` (and only counts after the handshake),
    // so that is when requests open.
    let loaded = false
    const connection = createArtifactConnection({
      getFrameWindow: () => iframeRef.current?.contentWindow ?? null,
      nonce,
      sessionId,
      hostContext: getArtifactHostContext(),
      onRuntimeError: (error) => onErrorRef.current?.(formatHarnessError(error)),
      onOpenLink: (url) => onOpenLinkRef.current?.(url),
      onSizeChanged: (height) => {
        const next = clampArtifactHeight(height)
        heightCallback.current?.(next)
        // Ignore sub-pixel jitter so a self-measuring page can't oscillate.
        setContentHeight((prev) => (prev !== null && Math.abs(prev - next) <= 1 ? prev : next))
        if (!loaded) {
          loaded = true
          requestCallback.current?.((method, params) => requestArtifactPage(connection, method, params))
          onReadyRef.current?.()
        }
      },
    })
    // Closing settles every outstanding request as "no answer" and revokes the retained handle.
    connection.closed.addEventListener('abort', () => requestCallback.current?.(null))
    return connection.close
  }, [nonce, sessionId, srcDoc])

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox={allowScripts ? 'allow-scripts' : ''}
      srcDoc={srcDoc}
      style={autoHeight ? { height: contentHeight ?? defaultAutoHeightPx } : undefined}
      // White like a browser page: the HTML assumes it, whatever the app theme.
      // A script-less frame is only a picture of the page (a streaming preview or a stand-in for the live view). It has no
      // script to hand a clicked link to the host, so it would navigate itself away: it takes no clicks.
      className={cn(
        'w-full border-0 bg-white',
        autoHeight ? '' : 'h-full',
        !allowScripts && 'pointer-events-none',
        className,
      )}
    />
  )
}
