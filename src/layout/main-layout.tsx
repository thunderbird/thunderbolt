/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { InAppIncognitoFrame } from '@/components/chat/retention-prototype/in-app/in-app-retention'
import { CreateItemLayout } from '@/components/create-item/create-item-layout'
import { DownloadAppBannerDesktop } from '@/components/download-app-banner-desktop'
import { DownloadAppBannerMobile } from '@/components/download-app-banner-mobile'
import { FloatingHeader } from '@/components/floating-header'
import { Dialog } from '@/components/ui/dialog'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { ResponsiveModalContentComposable } from '@/components/ui/responsive-modal'
import { SidebarInset } from '@/components/ui/sidebar'
import { ActiveContentView } from '@/content-view/active-content-view'
import { useContentView } from '@/content-view/context'
import { useIsMobile, useIsNativeMobile } from '@/hooks/use-mobile'
import { edgeSpacing } from '@/lib/constants'
import { isTauri, isTauriDesktop } from '@/lib/platform'
import { useSettings } from '@/hooks/use-settings'
import { AnimatePresence, m } from 'framer-motion'
import { Suspense } from 'react'
import { usePanelRef } from 'react-resizable-panels'
import { Outlet, useLocation } from 'react-router'
import { PageFallback } from '@/loading'
import { routeHostsContentView } from './content-view-host'
import { sharedHeaderHasControls } from './shared-header'
import { TopBannerColumn } from './top-banner-column'
import { contentViewPanelId, useContentViewPanel } from './use-content-view-panel'

/** The main app shell: sidebar-inset content area, floating header, and the
 *  resizable content-view panel beside it. */
export default function Page() {
  const panelRef = usePanelRef()
  const { pathname } = useLocation()
  const { state, close } = useContentView()
  const { isMobile } = useIsMobile()
  const isNativeMobile = useIsNativeMobile()
  const { contentViewWidth } = useSettings({
    content_view_width: Number,
  })
  const showsSharedHeader = sharedHeaderHasControls({ pathname, isMobile, isDesktopApp: isTauriDesktop() })
  const isOpen = state.type !== null
  // A route that hosts the view itself (`/apps/`) leaves this aside collapsed.
  const drawsDesktopPanel = !isMobile && !routeHostsContentView(pathname)
  const isDesktopPanelOpen = isOpen && drawsDesktopPanel
  const { handleLayoutChanged, transitionWidth } = useContentViewPanel({
    isOpen: isDesktopPanelOpen,
    panelRef,
    savedWidth: contentViewWidth.value,
    saveWidth: contentViewWidth.setValue,
  })

  return (
    <SidebarInset className="h-full flex flex-col">
      <TopBannerColumn>
        <ResizablePanelGroup
          orientation="horizontal"
          // Container for the aside's pinned width (`transitionWidth` below), in `cqw`.
          className="[container-type:inline-size]"
          onLayoutChanged={(layout) => {
            void handleLayoutChanged(layout)
          }}
        >
          {/* 360px is the content floor the create-item container query in
            index.css derives its 900px breakpoint from — if this changes,
            re-derive that literal. */}
          <ResizablePanel minSize={isMobile ? '0%' : '360px'}>
            <CreateItemLayout>
              {/* Dev-only retention prototype: frames the pane while the session is incognito. */}
              <InAppIncognitoFrame className="h-full">
                {/* Wherever it has something to show — see `sharedHeaderHasControls`.
                  `/apps/` was chromeless for a while, on the reasoning that a
                  customer's app is the content and a bar above it duplicates the
                  app's own header. That cost the whole shared toolbar:
                  back/forward, the sidebar toggle, and — on frameless
                  Windows/Linux — the only drag region the window had. Putting it
                  back unconditionally then drew an empty bar over the app on web,
                  because everything else in the header is gated on `/chats`. */}
                {showsSharedHeader && <FloatingHeader />}
                {!isTauri() && (
                  <>
                    <DownloadAppBannerMobile />
                    <DownloadAppBannerDesktop />
                  </>
                )}
                <div
                  className="flex-1 overflow-auto"
                  style={{
                    // Reserve the home-indicator safe area, but don't double-count it
                    // with the on-screen keyboard: when the keyboard is open (`--kb` > 0)
                    // it already covers that region, so subtract it. Without this, the
                    // safe-area inset stacks on top of `chat-ui`'s `var(--kb)` and shoves
                    // a bottom-anchored input well above the keyboard (THU-586). At rest
                    // (`--kb` = 0) this is the full safe-area inset. Native mobile keeps
                    // at least the standard 12px edge spacing when the inset is smaller.
                    paddingBottom: isNativeMobile
                      ? `max(var(--safe-area-bottom-padding) - var(--kb, 0px), ${edgeSpacing.mobile}px)`
                      : 'max(var(--safe-area-bottom-padding) - var(--kb, 0px), 0px)',
                  }}
                >
                  <Suspense fallback={<PageFallback />}>
                    <Outlet />
                  </Suspense>
                </div>
              </InAppIncognitoFrame>
            </CreateItemLayout>
          </ResizablePanel>
          {isDesktopPanelOpen && (
            <ResizableHandle withHandle className="h-full">
              {/* 
              Webview cursor mask: When a webview is displayed in the right panel,
              it overlays the resize handle, making the right half non-interactive.
              This div covers the right side to show the correct cursor (default
              instead of ew-resize) over the non-clickable area.
            */}
              {state.type === 'preview' && (
                <div className="absolute inset-y-0 left-1/2 w-2 cursor-default z-10" aria-hidden="true" />
              )}
            </ResizableHandle>
          )}
          {drawsDesktopPanel && (
            <ResizablePanel
              id={contentViewPanelId}
              panelRef={panelRef}
              collapsible
              defaultSize="0%"
              minSize="0%"
              collapsedSize="0%"
              onResize={(panelSize, _id, prevPanelSize) => {
                if (prevPanelSize && prevPanelSize.asPercentage > 0 && panelSize.asPercentage === 0) {
                  close()
                }
              }}
              className="overflow-hidden"
            >
              <AnimatePresence initial={false}>
                {isOpen && (
                  <m.div
                    key="sidebar-content"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.15 }}
                    className="h-full"
                    // While the panel animates, hold the content at its settled width so it slides
                    // in with the panel's edge rather than reflowing as the panel grows.
                    style={transitionWidth === null ? undefined : { width: `calc(100cqw * ${transitionWidth / 100})` }}
                  >
                    <ActiveContentView />
                  </m.div>
                )}
              </AnimatePresence>
            </ResizablePanel>
          )}
        </ResizablePanelGroup>
      </TopBannerColumn>
      {isMobile && (
        <Dialog open={isOpen} onOpenChange={(nextOpen) => !nextOpen && close()}>
          <ResponsiveModalContentComposable className="gap-0 p-0" flush>
            <ActiveContentView />
          </ResponsiveModalContentComposable>
        </Dialog>
      )}
    </SidebarInset>
  )
}
