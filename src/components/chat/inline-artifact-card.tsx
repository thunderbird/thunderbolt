/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ArtifactActions } from '@/components/artifact/artifact-actions'
import { EmbeddedErrorStrip } from '@/components/embedded'
import { SandboxedHtmlFrame } from '@/components/artifact/sandboxed-html-frame'
import { Button } from '@/components/ui/button'
import { useAppSettled } from '@/hooks/use-app-settled'
import { useHeldFor } from '@/hooks/use-held-for'
import { useOnScreen } from '@/hooks/use-on-screen'
import { cn } from '@/lib/utils'
import { Trans, useLingui } from '@lingui/react/macro'
import { AppWindow, PanelRight } from 'lucide-react'
import { useReducer, useRef } from 'react'
import type { PageDefinition } from '@shared/page-protocol'
import { InlinePage } from '@/pages/inline-page'
import { usePageStore } from '@/pages/page-store'

/** How long a held-back native artifact waits, after its reply settles, for the thread to stop moving. */
const releaseDelayMs = 500

/**
 * Whether the (possibly partial) HTML has anything renderable in `<body>` yet.
 * Used to avoid showing a blank frame while only the `<head>`/CSS is streaming.
 */
const hasRenderableBody = (html: string): boolean => {
  if (!html.trim()) {
    return false
  }
  const body = new DOMParser().parseFromString(html, 'text/html').body
  return !!body && (body.children.length > 0 || (body.textContent ?? '').trim().length > 0)
}

type InlineArtifactCardProps = {
  html: string
  page?: PageDefinition
  title: string
  /** The call has not finished: the header reads "Generating…" and is inert. */
  streaming?: boolean
  /** While true, render a scripts-off preview of the (partial) HTML as the model writes it. Off once the call is complete. */
  composing?: boolean
  /**
   * The live renderer loads and is measured out of sight, but a stand-in of the same size is shown until this is false,
   * so nothing moves while the page around it is still changing.
   */
  holdLive?: boolean
  /** Opens the artifact in the side panel; omitted while streaming or when no panel is available. */
  onOpenInPanel?: () => void
}

type CardState = {
  open: boolean
  /** Only the user's own collapse animates. The first reveal is instant: the thread scrolls to follow the reply, and a
   * card growing over 200ms makes it chase a moving target. */
  animateToggle: boolean
  runtimeError: string | null
}

type CardAction = { type: 'toggle' } | { type: 'reload' }

const cardReducer = (state: CardState, action: CardAction): CardState => {
  switch (action.type) {
    case 'toggle':
      return { ...state, open: !state.open, animateToggle: true }
    case 'reload':
      return { ...state, runtimeError: null }
  }
}

/**
 * A verified HTML artifact rendered inline in the chat transcript as its own
 * card. It shows the page background like the tool accordions (same hover), set
 * apart only by a permanent border and a divided header. The whole header is one hit target:
 * it collapses the card on click and highlights on hover across its full width,
 * with no chevron. It's open by default with ephemeral collapse state. While
 * streaming the header is inert (no toggle, no hover) and shows a shimmering
 * "Generating…"; no blank frame appears until the body has content. Once done
 * the iframe auto-sizes to its content (so a tall artifact grows the card rather
 * than scrolling inside it) and runtime errors surface as a strip.
 */
export const InlineArtifactCard = ({
  html,
  title,
  page,
  streaming = false,
  composing = false,
  holdLive: holdLiveNow = false,
  onOpenInPanel,
}: InlineArtifactCardProps) => {
  // The thread keeps scrolling and the card keeps opening for a moment after the reply ends. A native view shown
  // in that window lands at a stale position, so the release waits for the layout to stop moving.
  const holdLive = useHeldFor(holdLiveNow, releaseDelayMs)
  const { t } = useLingui()
  const [{ open, animateToggle, runtimeError }, dispatch] = useReducer(cardReducer, {
    open: true,
    animateToggle: false,
    runtimeError: null,
  })
  const containerRef = useRef<HTMLDivElement>(null)
  const settled = useAppSettled()
  const onScreen = useOnScreen(containerRef)
  // Run the artifact's scripts only once the app has settled after its initial load AND it's on screen.
  const enabled = settled && onScreen
  // Latch once the body has content so we don't re-parse the growing HTML with DOMParser on every streamed
  // token — once shown, it stays shown.
  const shownRef = useRef(false)
  if (!shownRef.current && composing && hasRenderableBody(html)) {
    shownRef.current = true
  }
  const live = !!page && !streaming
  // The live renderer's own session: its document has loaded (so its height is known) once it is painted.
  const liveSession = (state: ReturnType<typeof usePageStore.getState>) =>
    live ? state.sessions.find((item) => item.page.id === page.id) : undefined
  const painted = usePageStore((state) => liveSession(state)?.painted ?? false)
  const height = usePageStore((state) => liveSession(state)?.height ?? 0)
  const sessionError = usePageStore((state) => liveSession(state)?.error ?? null)
  const measured = live && painted
  // Before it is measured the card is just its header: the page loads out of sight, so the card opens once, at its
  // final height, instead of growing as the page around it changes. A load error must still be seen.
  const standIn = measured && holdLive
  // Mounted as soon as the live page is, inside the collapsed card, so it has loaded by the time the card opens.
  const mountStandIn = live && holdLive
  const showBody = (composing && shownRef.current) || standIn || (measured && !holdLive) || (live && !!sessionError)
  // Clear a stale error only at a reload boundary (the document changed). The harness reports a
  // load-time error *before* `ready`, so clearing on `ready` would wipe an error the user never
  // saw. Adjusting state during render is the React-blessed reset-on-prop-change.
  const lastHtmlRef = useRef(html)
  if (lastHtmlRef.current !== html) {
    lastHtmlRef.current = html
    dispatch({ type: 'reload' })
  }

  // While generating the header is inert: no collapse, no hover, not focusable.
  const interactive = !streaming
  const toggle = () => dispatch({ type: 'toggle' })

  const titleLabel = (
    <>
      <AppWindow className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate text-sm font-medium text-muted-foreground">{title}</span>
    </>
  )

  return (
    <div ref={containerRef} className="my-2 overflow-hidden rounded-xl border border-border">
      <div
        className={cn(
          'flex h-10 items-stretch justify-between gap-2',
          // Only divide the header from the body when there is a body — otherwise (e.g. while
          // generating, before any content) this border stacks on the card's bottom border.
          open && showBody && 'border-b border-border',
        )}
      >
        {/* A real <button> owns the toggle so Enter/Space work natively and screen readers don't
            see a button nested inside a button. It fills the row (flex-1, edge-to-edge padding) so
            the whole left region is one hit target; pl-4 lines the icon up with the tool accordions.
            No fill — hover matches the tool accordions' bg-secondary; inert while streaming. */}
        {interactive ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 pl-4 pr-2 text-left outline-none transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {titleLabel}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-4">{titleLabel}</div>
        )}
        {streaming ? (
          <span className="shimmer-text flex shrink-0 items-center pr-4 text-xs font-medium">
            <Trans>Generating…</Trans>
          </span>
        ) : (
          // The header highlights on hover, so a plain ghost hover would blend in — these buttons
          // use a stronger translucent-foreground circle that reads on top of it. pr-2 lines the
          // rightmost icon up with the tool accordion's chevron.
          <div className="flex shrink-0 items-center gap-1 pr-2">
            <ArtifactActions
              html={html}
              title={title}
              buttonClassName="text-muted-foreground hover:bg-foreground/10 dark:hover:bg-foreground/20"
            />
            {onOpenInPanel && (
              <Button
                variant="ghost"
                size="icon"
                className="size-8 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/10 dark:hover:bg-foreground/20"
                title={t`Open in side panel`}
                onClick={onOpenInPanel}
              >
                <PanelRight className="size-4" />
              </Button>
            )}
          </div>
        )}
      </div>
      <div
        className={cn(
          'grid',
          animateToggle && 'transition-[grid-template-rows] duration-200 ease-out',
          open && showBody ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
      >
        {/* min-h-0 lets the row collapse to exactly 0 — without it the grid leaves a ~1px
            sliver of the frame above the card's bottom border when closed. The live page stays mounted inside
            while the row is collapsed, so it can load and be measured at the card's width. */}
        <div className="min-h-0 overflow-hidden">
          {!streaming && runtimeError && <EmbeddedErrorStrip message={runtimeError} />}
          <div className="relative">
            {composing && shownRef.current && (
              <SandboxedHtmlFrame html={html} title={title} autoHeight allowScripts={false} />
            )}
            {/* The stand-in has the live page's measured height, so swapping them moves nothing. */}
            {mountStandIn && (
              <div style={{ height }}>
                <SandboxedHtmlFrame html={html} title={title} allowScripts={false} className="bg-transparent" />
              </div>
            )}
            {live && (
              <div className={measured && !holdLive ? undefined : 'absolute inset-x-0 top-0'}>
                <InlinePage page={page} enabled={enabled} concealed={holdLive} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
