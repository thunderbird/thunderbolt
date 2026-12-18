/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { X } from 'lucide-react'
import type { PageSession } from '../page-store'
import type { PagePanelState } from '../use-page-panel-state'
import { IosAddressPill } from './ios-address-pill'
import { IosChromeButton } from './ios-chrome-button'
import { IosOpenPagesSheet } from './ios-open-pages-sheet'

/** Close, the page's host, and the open-pages count: the iOS browser's whole header. */
export const IosBrowserTopBar = ({
  session,
  state,
  blank,
}: {
  session: PageSession
  state: PagePanelState
  blank: boolean
}) => {
  const { t } = useLingui()
  return (
    <div data-ios-browser-top-bar className="flex shrink-0 items-center gap-2 px-3 py-2">
      <IosChromeButton label={t`Close browser`} onClick={state.closePanel}>
        <X className="size-5" />
      </IosChromeButton>
      <div className="flex min-w-0 flex-1 justify-center">
        <IosAddressPill
          key={session.id}
          url={blank ? '' : session.browser.url}
          inputRef={state.addressRef}
          disabled={state.busy}
          onNavigate={(url) => state.runNavigation({ type: 'navigate', url })}
        />
      </div>
      <IosOpenPagesSheet
        tabs={state.tabs}
        activeId={session.id}
        pinnedTitles={new Map(state.pinnedPages.map((page) => [page.id, page.title]))}
        onSelect={state.select}
        onClose={state.closeTab}
        onCloseAll={state.closeAllTabs}
        onNewTab={state.newTab}
      />
    </div>
  )
}
