/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DrawerTitle } from '@/components/ui/drawer'
import { MobileActionSheetShell } from '@/components/ui/mobile-action-sheet'
import type { PageSession } from '../page-store'
import type { SavedPage } from '../saved-page'
import { MobileBrowserTabCard } from './mobile-browser-tab-card'
import { pageHost, pageTitle } from './page-label'

type MobileBrowserTabsSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  tabs: PageSession[]
  activeId: string
  pinnedPages: SavedPage[]
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNewTab: () => void
  onCloseAll: () => void
}

/**
 * Every open tab as a card in a grid, since the narrow top bar has room only for how many there are. The title and
 * the actions stay in view while the cards scroll.
 */
export const MobileBrowserTabsSheet = ({
  open,
  onOpenChange,
  tabs,
  activeId,
  pinnedPages,
  onSelect,
  onClose,
  onNewTab,
  onCloseAll,
}: MobileBrowserTabsSheetProps) => {
  const { t } = useLingui()
  const labels = { newTab: t`New tab`, untitled: t`Page` }
  const pinnedById = new Map(pinnedPages.map((page) => [page.id, page.title]))
  return (
    <MobileActionSheetShell open={open} onOpenChange={onOpenChange}>
      <div className="flex min-h-0 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-3 pt-2">
          <DrawerTitle className="text-xl font-semibold leading-none">
            <Plural value={tabs.length} one="# open page" other="# open pages" />
          </DrawerTitle>
          <Button
            variant="ghost"
            className="-mr-2 font-semibold text-agent hover:text-agent"
            onClick={() => onOpenChange(false)}
          >
            <Trans>Done</Trans>
          </Button>
        </div>
        <ul className="grid min-h-0 grid-cols-2 gap-3 overflow-y-auto px-4 pb-4">
          {tabs.map((tab) => (
            <MobileBrowserTabCard
              key={tab.id}
              title={pageTitle(tab, labels, pinnedById.get(tab.page.id))}
              host={pageHost(tab)}
              active={tab.id === activeId}
              openedByAgent={tab.openedByAgent === true}
              onSelect={() => {
                onSelect(tab.id)
                onOpenChange(false)
              }}
              onClose={() => {
                onClose(tab.id)
                // Closing the last tab closes the browser, which takes this sheet with it.
                if (tabs.length === 1) {
                  onOpenChange(false)
                }
              }}
            />
          ))}
        </ul>
        <div className="flex shrink-0 items-center justify-between border-t px-4 pb-[var(--modal-footer-inset)] pt-3">
          <Button
            variant="ghost"
            className="font-semibold text-destructive hover:text-destructive"
            onClick={() => {
              onCloseAll()
              onOpenChange(false)
            }}
          >
            <Trans>Close all</Trans>
          </Button>
          <Button
            variant="ghost"
            className="rounded-full bg-agent/15 px-4 font-semibold text-agent hover:bg-agent/25 hover:text-agent"
            onClick={() => {
              onNewTab()
              onOpenChange(false)
            }}
          >
            <Plus />
            <Trans>New page</Trans>
          </Button>
        </div>
      </div>
    </MobileActionSheetShell>
  )
}
