/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { ArrowLeft, ChevronLeft, X } from 'lucide-react'
import {
  Children,
  createContext,
  useContext,
  useRef,
  useState,
  type AnimationEvent,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

import { useDetailPresentation } from '@/components/detail-presentation'
import { useMobileForegroundPortalTarget } from '@/components/ui/mobile-foreground-portal'

import { SlideInPanel } from '@/components/slide-in-panel'
import { BackButton } from '@/components/ui/back-button'
import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { floatingFormFooterClass, stickyFormFooterClass } from '@/components/ui/form-footer'
import { mobileHeaderControlFillClass, panelFieldSurfaceClass } from '@/components/ui/modal-styles'
import {
  ResponsiveModalContentComposable,
  ResponsiveModalActions,
  ResponsiveModalPinnedHeader,
  useResponsiveModalContext,
} from '@/components/ui/responsive-modal'
import { useIsMobile } from '@/hooks/use-mobile'
import { useScrollEdges } from '@/hooks/use-scroll-edges'
import { cn } from '@/lib/utils'

/**
 * Shared anatomy for the slide-in detail panels (skills, agents, CLI): one
 * scrollable column with a fixed header — title block left, actions pinned
 * top-right — so the panels read as one system.
 */

/**
 * A form footer's step-back arrow, pushed to the footer's left edge. On a page it renders nothing: the
 * page's back link already goes up a step (see `DetailParentScope`), and two ways back would disagree.
 */
export const DetailStepBack = ({ className, ...props }: ComponentProps<typeof BackButton>) =>
  useDetailPresentation().kind === 'page' ? null : <BackButton className={cn('mr-auto', className)} {...props} />

/** Uppercase hairline section heading. Children beyond text (e.g. an info
 *  tooltip) lay out inline via the flex row. */
export const DetailSectionTitle = ({ children }: { children: ReactNode }) => (
  <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
    {children}
  </h3>
)

/** Hairline divider between detail sections (transparent-on-surface idiom). */
export const DetailDivider = () => <div className="h-px shrink-0 bg-border/60" />

type DetailPanelProps = {
  /** Optional leading icon tile rendered beside the title. */
  icon?: ReactNode
  title: string
  /** Optional provenance/subtitle line under the title. */
  subtitle?: string
  /** Extra header actions (e.g. a ⋯ menu), rendered left of the Close button. */
  actions?: ReactNode
  onClose: () => void
  /** Hide when the containing modal supplies its own close control. */
  showCloseButton?: boolean
  /** Fill the available height when content owns its scroller, with outer scrolling as a short-screen fallback. */
  bodyLayout?: 'scroll' | 'fill'
  children: ReactNode
}

/**
 * The panel frame: header (title block + actions + Close) above a scrollable
 * body. Deliberately transparent — on desktop it sits inside the slide-in
 * surface card, on mobile inside the full-screen overlay — so content lies
 * flat on the surface with hairline dividers instead of nested cards.
 */
export const DetailPanel = ({
  icon,
  title,
  subtitle,
  actions,
  onClose,
  showCloseButton = true,
  bodyLayout = 'scroll',
  children,
}: DetailPanelProps) => {
  const { t } = useLingui()
  const { isMobile } = useResponsiveModalContext()
  const presentation = useDetailPresentation()

  if (presentation.kind === 'page') {
    return (
      <DetailPage
        icon={icon}
        title={title}
        subtitle={subtitle}
        actions={actions}
        backLabel={presentation.backLabel}
        onBack={presentation.onBack ?? onClose}
        bodyLayout={bodyLayout}
      >
        {children}
      </DetailPage>
    )
  }

  return (
    // No bottom padding on mobile: the scroll container below carries the
    // safe-area / keyboard inset, so adding one here would double it and strand
    // the footer above the window edge.
    <section
      className="relative flex h-full flex-1 flex-col overflow-hidden px-4 text-foreground md:px-6 md:pb-5"
      style={isMobile ? { maxHeight: 'calc(100% - var(--kb, 0px))' } : undefined}
    >
      {/* Mobile pins the corner controls and the title bar between them — the
          title sits centered in the control row, freeing content space. */}
      {isMobile && actions && <ResponsiveModalActions>{actions}</ResponsiveModalActions>}
      {isMobile && <ResponsiveModalPinnedHeader title={title} subtitle={subtitle} />}

      {!isMobile && (
        // mt-2.5 brings the icon tile's top gap to 24px ((64 − 36) / 2 + 10),
        // matching the panel's md:px-6 left padding.
        <header className="relative mt-2.5 flex h-16 shrink-0 items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            {icon}
            <div className="flex min-w-0 flex-col justify-center leading-tight">
              <h2 className="min-w-0 truncate text-xl leading-tight text-foreground">{title}</h2>
              {subtitle && <span className="truncate text-sm text-muted-foreground">{subtitle}</span>}
            </div>
          </div>
          {/* Pin the controls to the card's top-right corner, 8px from both
              edges (right: 24px padding − 16px; top: 8px − the header's 10px
              margin). Close sits outermost (the desktop convention); the
              mobile shell instead splits them across the top corners. */}
          <div className="absolute -right-4 -top-0.5 flex shrink-0 items-center gap-0.5">
            {actions}
            {showCloseButton && (
              <Button
                variant="ghost"
                size="icon"
                onClick={onClose}
                aria-label={t`Close details`}
                className={mutedIconButtonClass}
              >
                <X />
              </Button>
            )}
          </div>
        </header>
      )}

      {/* On desktop the sticky footer (stickyFormFooterClass) covers the bottom
          of the scrollport, so scroll padding keeps a focused field above it.
          On mobile the panel frame ends at the keyboard boundary, giving this
          body a genuinely smaller scrollport. Bottom padding reserves the
          absolutely positioned action row; the generated keyboard-height
          spacer provides real scroll runway even when a short form otherwise
          fits and iOS has panned its focused field awkwardly. */}
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto md:pt-4 md:scroll-pb-[calc(var(--touch-height-default)+2rem)] max-md:pt-[calc(var(--modal-top-inset)+1rem)] max-md:pb-[calc(var(--touch-height-default)+var(--modal-footer-inset))]',
          bodyLayout === 'scroll' && "max-md:after:h-[var(--kb,0px)] max-md:after:shrink-0 max-md:after:content-['']",
          floatingFormFooterClass,
        )}
      >
        {children}
      </div>
    </section>
  )
}

/** The page header's toolbar row, which `DetailHeaderToolbar` content portals into. Null outside a desktop page. */
const DetailHeaderSlotContext = createContext<HTMLElement | null>(null)

/**
 * Controls that belong with the title rather than the content, such as a picker's search field: pinned in
 * a desktop page's header so they stay put while the content scrolls. A panel or phone page has no header
 * row for them, so there they render in place.
 */
export const DetailHeaderToolbar = ({ children }: { children: ReactNode }) => {
  const slot = useContext(DetailHeaderSlotContext)
  return slot ? createPortal(children, slot) : children
}

/**
 * The gutter that holds a full-width page row to the Settings content column (`SettingsPageShell`: 760px
 * wide with 2rem gutters). Measured off the page section (a size container) rather than `%`, so a row nested
 * inside the padded scroller (the form footer) can reach back out by exactly the same amount.
 */
const pageGutterClass = '@container [--page-gutter:max(2rem,calc((100cqw-696px)/2))]'

/** Pads a full-width page row to the content column, so its border and the scrollbar reach the pane edges. */
const pageColumnPaddingClass = 'md:px-(--page-gutter)'

type DetailPageProps = Pick<DetailPanelProps, 'icon' | 'title' | 'subtitle' | 'actions' | 'bodyLayout' | 'children'> & {
  backLabel: string
  onBack: () => void
}

/** Desktop sticky footer on the page background, which is what an item page sits on (not the panel card). */
const pageStickyFormFooterClass = cn(
  stickyFormFooterClass,
  'md:[&_[data-slot=form-footer]]:bg-background',
  // Sticky insets stop at the scroller's 24px bottom padding, which would leave a strip of content showing
  // under the footer. Stretch the footer over that padding (pinned and in flow) so it meets the edge.
  'md:[&_[data-slot=form-footer]]:-bottom-6 md:[&_[data-slot=form-footer]]:-mb-6 md:[&_[data-slot=form-footer]]:pb-6',
  // Full width like the header, with the buttons kept on the content column.
  'md:[&_[data-slot=form-footer]]:mx-[calc(var(--page-gutter)*-1)] md:[&_[data-slot=form-footer]]:px-(--page-gutter)',
  // Borderless at rest; an edge fades in only while content runs on beneath it, matching the header.
  'md:[&_[data-slot=form-footer]]:border-t md:[&_[data-slot=form-footer]]:border-transparent',
  'md:[&_[data-slot=form-footer]]:transition-[border-color,box-shadow] md:[&_[data-slot=form-footer]]:duration-500 md:[&_[data-slot=form-footer]]:ease-out',
  'md:data-content-below:[&_[data-slot=form-footer]]:border-border/60',
  'md:data-content-below:[&_[data-slot=form-footer]]:shadow-[0_-8px_16px_-8px_rgb(0_0_0/0.4)]',
)

/**
 * A `DetailPanel` drawn as a page in its list's place (see `SettingsDrillIn`). Desktop heads it with a
 * back link to the list above the title row. A phone puts the back button and title in the floating
 * header row, like a section page, with the actions at its top-right.
 */
const DetailPage = ({ icon, title, subtitle, actions, backLabel, onBack, bodyLayout, children }: DetailPageProps) => {
  const { t } = useLingui()
  const { isMobile } = useIsMobile()
  const portalTarget = useMobileForegroundPortalTarget()
  const backAriaLabel = t`Back to ${backLabel}`
  // The header and footer pin to the scroller's edges; each draws an edge only while content passes beneath it.
  const [scrollerRef, scrollEdges] = useScrollEdges()
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)

  return (
    <section
      aria-label={title}
      data-content-below={scrollEdges.below || undefined}
      className={cn(
        'relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden text-foreground md:pt-12',
        pageGutterClass,
        panelFieldSurfaceClass,
        pageStickyFormFooterClass,
      )}
      // Ends at the keyboard on a phone, like the panel, so the floating footer stays above it.
      style={isMobile ? { maxHeight: 'calc(100% - var(--kb, 0px))' } : undefined}
    >
      {isMobile &&
        portalTarget &&
        createPortal(
          <>
            <Button
              variant="ghost"
              size="icon"
              aria-label={backAriaLabel}
              className={cn(mutedIconButtonClass, mobileHeaderControlFillClass, 'fixed left-2 z-30')}
              style={{ top: 'var(--header-control-top)' }}
              onClick={onBack}
            >
              <ArrowLeft />
            </Button>
            <div
              className="pointer-events-none fixed left-1/2 z-30 flex h-[var(--touch-height-lg)] max-w-[50vw] -translate-x-1/2 items-center"
              style={{ top: 'var(--header-control-top)' }}
            >
              <h1 className="truncate text-[length:var(--font-size-body)] font-semibold text-foreground">{title}</h1>
            </div>
            {actions && (
              <div className="fixed right-2 z-30 flex items-center" style={{ top: 'var(--header-control-top)' }}>
                {actions}
              </div>
            )}
          </>,
          portalTarget,
        )}

      {!isMobile && (
        <div
          data-slot="detail-page-header"
          data-scrolled={scrollEdges.above || undefined}
          className={cn(
            'relative z-10 shrink-0 border-b border-transparent pb-3 transition-[border-color,box-shadow] duration-500 ease-out data-scrolled:border-border/60 data-scrolled:shadow-[0_8px_16px_-8px_rgb(0_0_0/0.4)]',
            pageColumnPaddingClass,
          )}
        >
          <button
            type="button"
            onClick={onBack}
            aria-label={backAriaLabel}
            className="-ml-1 -my-1.5 flex w-fit cursor-pointer items-center gap-0.5 rounded-md px-1 py-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
            {backLabel}
          </button>
          <header className="mt-2 flex min-h-[var(--touch-height-xl)] shrink-0 items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              {icon}
              <div className="flex min-w-0 flex-col justify-center">
                <h1 className="truncate text-xl font-semibold text-foreground">{title}</h1>
                {subtitle && <span className="truncate text-sm text-muted-foreground">{subtitle}</span>}
              </div>
            </div>
            {/* Capped so a search field balances the title instead of crowding it. */}
            <div ref={setHeaderSlot} data-slot="detail-page-toolbar" className="min-w-0 max-w-80 flex-1 empty:hidden" />
            {actions && <div className="flex shrink-0 items-center gap-0.5 pr-2">{actions}</div>}
          </header>
        </div>
      )}

      {/* Same scroller contract as the panel body: the desktop sticky footer covers the bottom of the
          scrollport, and the phone floating footer is pinned against this frame. */}
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto md:pb-6 md:pt-3 md:scroll-pb-[calc(var(--touch-height-default)+2rem)] max-md:px-4 max-md:pt-[calc(var(--header-inset)+0.75rem)] max-md:pb-[calc(var(--touch-height-default)+var(--modal-footer-inset))]',
          bodyLayout === 'scroll' && "max-md:after:h-[var(--kb,0px)] max-md:after:shrink-0 max-md:after:content-['']",
          pageColumnPaddingClass,
          floatingFormFooterClass,
        )}
        ref={scrollerRef}
      >
        <DetailHeaderSlotContext value={isMobile ? null : headerSlot}>{children}</DetailHeaderSlotContext>
      </div>
    </section>
  )
}

type DetailPanelSurfaceProps = {
  open: boolean
  onClose: () => void
  /** Fires after the responsive surface finishes its close animation. */
  onCloseComplete?: () => void
  children: ReactNode
}

/**
 * Keeps the last non-empty children mounted while the surface closes. Callers derive `open` from
 * whether they have a panel to show, so on close their children vanish at once and the card would
 * go blank mid-slide. Content is dropped when the close finishes, so reopening starts fresh.
 */
const useRetainedChildren = (children: ReactNode, onCloseComplete?: () => void) => {
  const hasChildren = Children.toArray(children).length > 0
  const lastChildrenRef = useRef(children)
  const [settledClosed, setSettledClosed] = useState(!hasChildren)
  if (hasChildren) {
    lastChildrenRef.current = children
    if (settledClosed) {
      setSettledClosed(false)
    }
  }
  return {
    content: hasChildren || settledClosed ? children : lastChildrenRef.current,
    handleCloseComplete: () => {
      setSettledClosed(true)
      onCloseComplete?.()
    },
  }
}

type ListDetailLayoutProps = {
  /** The list column. */
  list: ReactNode
  /** The `DetailPanelSurface`, plus any dialogs the page hangs off it. */
  children: ReactNode
}

/**
 * A list with its detail panel beside it. The section layout drops its desktop header inset for
 * this layout (see `SectionLayout`), so the panel runs the full window height while the list
 * column keeps the inset for itself.
 */
export const ListDetailLayout = ({ list, children }: ListDetailLayoutProps) => (
  <div data-slot="list-detail" className="relative flex h-full">
    <div className="min-w-0 flex-1 overflow-hidden md:pt-[var(--header-inset)] md:in-settings:pt-0">{list}</div>
    {children}
  </div>
)

/**
 * The responsive surface the detail panels render into. Desktop: an inline
 * right-side slide-in at a ~50/50 split with the list (half the viewport
 * minus half the sidebar), running the full height of its container, flush
 * with the window's right edge and divided from the list by a faint left
 * border — bg-panel (near-white in light mode) like the chat composer.
 * Mobile uses the same full-screen fade/scale modal as other responsive views.
 */
export const DetailPanelSurface = ({ open, onClose, onCloseComplete, children }: DetailPanelSurfaceProps) => {
  const { isMobile } = useIsMobile()
  const { content, handleCloseComplete } = useRetainedChildren(children, onCloseComplete)

  if (!isMobile) {
    return (
      <SlideInPanel
        open={open}
        onCloseComplete={handleCloseComplete}
        // Capped at its create-item-layout container (100cqw) so a panel
        // overlaying a chat column narrowed by the content-view aside fits that
        // column instead of being clipped. The 540px maximum plus a 360px
        // content floor is the 900px breakpoint in index.css — re-derive that
        // literal if either changes.
        width="min(clamp(var(--create-panel-min-width), calc(50vw - 128px), 540px), 100cqw)"
      >
        <div
          className={cn(
            'h-full overflow-hidden border-l border-border/60 bg-panel',
            panelFieldSurfaceClass,
            stickyFormFooterClass,
          )}
        >
          {content}
        </div>
      </SlideInPanel>
    )
  }
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <ResponsiveModalContentComposable
        className="gap-0 p-0"
        flush
        onAnimationEnd={(event: AnimationEvent<HTMLDivElement>) => {
          if (!open && event.target === event.currentTarget) {
            handleCloseComplete()
          }
        }}
      >
        {content}
      </ResponsiveModalContentComposable>
    </Dialog>
  )
}
