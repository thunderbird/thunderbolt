/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useIncognitoFocusSession } from '@/components/chat/retention-prototype/in-app/in-app-retention'
import { MobileSidebar } from '@/components/ui/mobile-sidebar'
import { SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { CreateItemProvider } from '@/components/create-item/context'
import { useSettings } from '@/hooks/use-settings'
import { SearchPaletteProvider } from '@/search/search-palette-context'
import SidebarComponent from '@/layout/sidebar'
import { useState } from 'react'
import { Outlet, useLocation } from 'react-router'
import './index.css'

const LayoutContent = () => {
  const { isMobile, openMobile, setOpenMobile, notifyMobileSidebarCloseSettled } = useSidebar()
  const { pathname } = useLocation()
  return (
    <CreateItemProvider pathname={pathname}>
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
    </CreateItemProvider>
  )
}

const Layout = ({ initialSidebarOpen }: { initialSidebarOpen: boolean }) => {
  const { sidebarState } = useSettings({
    sidebar_state: true,
  })

  // Initialization already read this preference. Keep that snapshot until the
  // live query answers, then follow local edits and sync updates as usual.
  const savedOpen = sidebarState.isLoading ? initialSidebarOpen : sidebarState.value
  // Dev-only retention prototype: an incognito session is a focus mode, so the
  // sidebar slides off-canvas (see `collapsible` in the sidebar) without
  // touching the saved preference, and returns to it afterwards.
  const incognitoFocus = useIncognitoFocusSession() !== null
  const open = savedOpen && !incognitoFocus
  // Leaving focus mode, the sidebar waits for the incognito frame to fold away
  // before sliding back, so the two motions read as one sequence. A manual
  // toggle afterwards drops the delay.
  const [prevFocus, setPrevFocus] = useState(incognitoFocus)
  const [returningFromFocus, setReturningFromFocus] = useState(false)
  if (prevFocus !== incognitoFocus) {
    setPrevFocus(incognitoFocus)
    setReturningFromFocus(!incognitoFocus)
  }
  const setOpen = (value: boolean) => {
    if (!incognitoFocus) {
      setReturningFromFocus(false)
      sidebarState.setValue(value)
    }
  }

  return (
    <SidebarProvider
      open={open}
      onOpenChange={setOpen}
      className={returningFromFocus ? '[&_[data-side][data-state=expanded]>div]:delay-[250ms]' : undefined}
    >
      {/* Inside the SidebarProvider so the palette's "Toggle sidebar" command can
          call the real `useSidebar().toggleSidebar()` (mobile drawer + desktop
          collapse). The palette's only opener lives in this sidebar too. */}
      <SearchPaletteProvider>
        <LayoutContent />
      </SearchPaletteProvider>
    </SidebarProvider>
  )
}

export default Layout
