/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MobileSidebar } from '@/components/ui/mobile-sidebar'
import { SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { CreateItemProvider } from '@/components/create-item/context'
import { useSettings } from '@/hooks/use-settings'
import { SearchPaletteProvider } from '@/search/search-palette-context'
import SidebarComponent from '@/layout/sidebar'
import { useSettingsLocationContext, useSettingsShortcut } from '@/layout/settings-modal'
import type { ReactNode } from 'react'
import { Outlet } from 'react-router'
import './index.css'

const LayoutContent = ({ overlay }: { overlay?: ReactNode }) => {
  const { isMobile, openMobile, setOpenMobile, notifyMobileSidebarCloseSettled } = useSidebar()
  const { appLocation, settingsLocation } = useSettingsLocationContext()
  useSettingsShortcut()

  // Key create panels on the URL actually showing, not the page behind Settings: opening
  // Settings, or switching its section, retires a panel the page underneath had open.
  return (
    <CreateItemProvider pathname={(settingsLocation ?? appLocation).pathname}>
      <MobileSidebar
        enabled={isMobile}
        open={openMobile}
        onOpenChange={setOpenMobile}
        onCloseComplete={notifyMobileSidebarCloseSettled}
        onCloseCancel={notifyMobileSidebarCloseSettled}
        sidebar={<SidebarComponent />}
      >
        <div className="h-full min-w-0 flex-1 overflow-hidden">
          <Outlet />
        </div>
      </MobileSidebar>
      {overlay}
    </CreateItemProvider>
  )
}

/**
 * The authenticated app shell. `overlay` renders inside the shell's providers but outside the
 * page outlet — the Settings modal, which sits over whatever page is open.
 */
const Layout = ({ initialSidebarOpen, overlay }: { initialSidebarOpen: boolean; overlay?: ReactNode }) => {
  const { sidebarState } = useSettings({
    sidebar_state: true,
  })

  // Initialization already read this preference. Keep that snapshot until the
  // live query answers, then follow local edits and sync updates as usual.
  const open = sidebarState.isLoading ? initialSidebarOpen : sidebarState.value
  const setOpen = (value: boolean) => sidebarState.setValue(value)

  return (
    <SidebarProvider open={open} onOpenChange={setOpen}>
      {/* Inside the SidebarProvider so the palette's "Toggle sidebar" command can
          call the real `useSidebar().toggleSidebar()` (mobile drawer + desktop
          collapse). The palette's only opener lives in this sidebar too. */}
      <SearchPaletteProvider>
        <LayoutContent overlay={overlay} />
      </SearchPaletteProvider>
    </SidebarProvider>
  )
}

export default Layout
