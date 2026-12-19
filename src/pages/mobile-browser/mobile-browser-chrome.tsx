/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { AppWindow, ArrowLeft, ArrowRight, CopyX, Pencil, Pin, PinOff, Plus, RotateCw, X } from 'lucide-react'
import type { AgentControl } from '@/browser/use-agent-control'
import { BrowserAddressBar } from '@/content-view/browser-address-bar'
import { canPinPage } from '../page-display'
import type { PageSession } from '../page-store'
import type { PagePanelState } from '../use-page-panel-state'
import { MobileBrowserBar } from './mobile-browser-bar'
import { MobileBrowserMenuSheet, type MobileBrowserMenuItem } from './mobile-browser-menu-sheet'
import { MobileBrowserTabsSheet } from './mobile-browser-tabs-sheet'
import { pageHost, pageTitle } from './page-label'
import { useMobileBrowserChromeState } from './use-mobile-browser-chrome-state'

type MobileBrowserChromeProps = {
  state: PagePanelState
  session: PageSession
  blank: boolean
  /** The page is a website this device can steer, so it has an address to edit and history to walk. */
  canNavigate: boolean
  canPick: boolean
  agent: AgentControl
}

/** The Android browser's controls above the page: the bar, the address it opens, and the sheets behind its buttons. */
export const MobileBrowserChrome = ({
  state,
  session,
  blank,
  canNavigate,
  canPick,
  agent,
}: MobileBrowserChromeProps) => {
  const { t } = useLingui()
  const ui = useMobileBrowserChromeState(state.addressRef)
  const pinned = state.pinnedPages.find((page) => page.id === session.page.id)
  const loading = session.browser.isLoading
  const menuItems: MobileBrowserMenuItem[] = [
    ...(canNavigate
      ? [
          {
            id: 'back',
            icon: ArrowLeft,
            label: t`Go back`,
            disabled: !session.browser.canGoBack || state.busy,
            onSelect: () => void state.runNavigation({ type: 'back' }),
          },
          {
            id: 'forward',
            icon: ArrowRight,
            label: t`Go forward`,
            disabled: !session.browser.canGoForward || state.busy,
            onSelect: () => void state.runNavigation({ type: 'forward' }),
          },
          {
            id: 'reload',
            icon: loading ? X : RotateCw,
            label: loading ? t`Stop loading` : t`Reload page`,
            disabled: blank || state.busy,
            onSelect: () => void state.runNavigation({ type: loading ? 'stop' : 'reload' }),
          },
        ]
      : []),
    { id: 'new-tab', icon: Plus, label: t`New tab`, onSelect: state.newTab },
    {
      id: 'pin',
      icon: Pin,
      label: t`Pin`,
      disabled: !canPinPage(session),
      onSelect: () => void state.pinPage(session, 'browser'),
    },
    {
      id: 'pin-app',
      icon: AppWindow,
      label: t`Pin as app`,
      disabled: !canPinPage(session),
      onSelect: () => void state.pinPage(session, 'app'),
    },
    ...(pinned
      ? [
          { id: 'rename', icon: Pencil, label: t`Rename`, onSelect: () => state.setRenamingPage(pinned) },
          { id: 'unpin', icon: PinOff, label: t`Unpin`, onSelect: () => void state.unpin(session.page.id) },
        ]
      : []),
    { id: 'close-all', icon: CopyX, label: t`Close all tabs`, onSelect: state.closeAllTabs },
  ]
  // A blank tab has nothing to read, so it opens straight to the address to type.
  const showAddress = canNavigate && (blank || ui.editingAddress)
  return (
    <>
      <MobileBrowserBar
        title={pageTitle(session, { newTab: t`New tab`, untitled: t`Page` }, pinned?.title)}
        host={pageHost(session)}
        secure={session.browser.url.startsWith('https://')}
        tabCount={state.tabs.length}
        picking={state.picker.isPicking}
        pickDisabled={!canPick || agent === 'working'}
        onClose={state.closePanel}
        onEditAddress={ui.editAddress}
        onTogglePicker={state.picker.toggle}
        onShowTabs={ui.showTabs}
        onShowMenu={ui.showMenu}
      />
      {showAddress && (
        <div
          data-page-address-row
          className="shrink-0 border-b px-2 py-2"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              ui.stopEditingAddress()
            }
          }}
        >
          <BrowserAddressBar
            key={session.id}
            url={blank ? '' : session.browser.url}
            inputRef={state.addressRef}
            disabled={state.busy}
            onNavigate={async (url) => {
              const navigated = await state.runNavigation({ type: 'navigate', url })
              if (navigated) {
                ui.stopEditingAddress()
              }
              return navigated
            }}
          />
        </div>
      )}
      <MobileBrowserTabsSheet
        open={ui.sheet === 'tabs'}
        onOpenChange={(open) => (open ? ui.showTabs() : ui.closeSheet())}
        tabs={state.tabs}
        activeId={session.id}
        pinnedPages={state.pinnedPages}
        onSelect={state.select}
        onClose={state.closeTab}
        onNewTab={state.newTab}
        onCloseAll={state.closeAllTabs}
      />
      <MobileBrowserMenuSheet
        open={ui.sheet === 'menu'}
        onOpenChange={(open) => (open ? ui.showMenu() : ui.closeSheet())}
        items={menuItems}
      />
    </>
  )
}
