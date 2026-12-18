/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { MobileActionSheet } from '@/components/ui/mobile-action-sheet'
import { cn } from '@/lib/utils'
import { PageIcon } from '../page-icon'
import type { PageSession } from '../page-store'
import type { SavedPage } from '../saved-page'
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
}

/** Every open tab as a list, since the narrow top bar has room only for how many there are. */
export const MobileBrowserTabsSheet = ({
  open,
  onOpenChange,
  tabs,
  activeId,
  pinnedPages,
  onSelect,
  onClose,
  onNewTab,
}: MobileBrowserTabsSheetProps) => {
  const { t } = useLingui()
  const labels = { newTab: t`New tab`, untitled: t`Page` }
  const pinnedById = new Map(pinnedPages.map((page) => [page.id, page.title]))
  return (
    <MobileActionSheet open={open} onOpenChange={onOpenChange} title={t`Tabs`}>
      <ul className="flex flex-col gap-1">
        {tabs.map((tab) => {
          const title = pageTitle(tab, labels, pinnedById.get(tab.page.id))
          const host = pageHost(tab)
          return (
            <li key={tab.id} className={cn('flex items-center rounded-xl', tab.id === activeId && 'bg-accent')}>
              <button
                type="button"
                aria-current={tab.id === activeId}
                className="flex min-h-[var(--min-touch-height)] min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  onSelect(tab.id)
                  onOpenChange(false)
                }}
              >
                <PageIcon source={tab.page.source} url={tab.browser.url} icons={tab.browser.faviconUrls} />
                <span className="min-w-0">
                  <span className="block truncate text-[length:var(--font-size-body)]">{title}</span>
                  {host && (
                    <span className="block truncate text-[length:var(--font-size-xs)] text-muted-foreground">
                      {host}
                    </span>
                  )}
                </span>
              </button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`Close tab ${title}`}
                className="size-10 shrink-0 rounded-xl text-muted-foreground"
                onClick={() => {
                  onClose(tab.id)
                  // Closing the last tab closes the browser, which takes this sheet with it.
                  if (tabs.length === 1) {
                    onOpenChange(false)
                  }
                }}
              >
                <X className="size-4" />
              </Button>
            </li>
          )
        })}
      </ul>
      <Button
        variant="outline"
        onClick={() => {
          onNewTab()
          onOpenChange(false)
        }}
      >
        <Plus />
        <Trans>New tab</Trans>
      </Button>
    </MobileActionSheet>
  )
}
