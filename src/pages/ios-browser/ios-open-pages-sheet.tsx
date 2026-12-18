/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { plural } from '@lingui/core/macro'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { Plus, X } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { isOpenedByAgent, type PageSession } from '../page-store'
import { usePageTabTitle } from '../use-page-tab-title'

/** The count of open pages; tapping it lists them as cards to switch between, close or add to. */
export const IosOpenPagesSheet = ({
  tabs,
  activeId,
  pinnedTitles,
  onSelect,
  onClose,
  onCloseAll,
  onNewTab,
}: {
  tabs: PageSession[]
  activeId: string
  pinnedTitles: ReadonlyMap<string, string>
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onCloseAll: () => void
  onNewTab: () => void
}) => {
  const { t } = useLingui()
  const tabTitle = usePageTabTitle(pinnedTitles)
  const [open, setOpen] = useState(false)
  /** Run a card or footer action, then put the sheet away so the page it chose is what shows. */
  const dismissAfter = (action: () => void) => () => {
    action()
    setOpen(false)
  }
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          aria-label={plural(tabs.length, { one: '# open page', other: '# open pages' })}
          className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg border-2 text-xs font-semibold"
        >
          {tabs.length}
        </button>
      </SheetTrigger>
      <SheetContent side="bottom" hideCloseButton className="max-h-[85dvh] gap-0 rounded-t-2xl p-0">
        <SheetHeader className="flex-row items-center justify-between px-5 pt-5 pb-3">
          <SheetTitle className="text-lg">
            <Plural value={tabs.length} one="# open page" other="# open pages" />
          </SheetTitle>
          <SheetClose asChild>
            <Button variant="ghost" className="-mr-2 text-primary">
              <Trans>Done</Trans>
            </Button>
          </SheetClose>
        </SheetHeader>
        <SheetDescription className="sr-only">
          <Trans>Choose a page to switch to, or close the pages you are done with.</Trans>
        </SheetDescription>
        <ul className="grid min-h-0 grid-cols-2 gap-3 overflow-y-auto px-4 pb-4">
          {tabs.map((tab) => {
            const title = tabTitle(tab)
            const selected = tab.id === activeId
            return (
              <li
                key={tab.id}
                className={cn('relative overflow-hidden rounded-xl border bg-card', selected && 'border-primary')}
              >
                <button
                  type="button"
                  aria-current={selected || undefined}
                  onClick={dismissAfter(() => onSelect(tab.id))}
                  className="block w-full cursor-pointer text-left"
                >
                  <div className="relative h-24 bg-muted/50 p-3">
                    <div aria-hidden="true" className="space-y-2">
                      <div className="h-2 w-2/3 rounded-md bg-muted" />
                      <div className="h-2 w-full rounded-md bg-muted" />
                      <div className="h-2 w-1/2 rounded-md bg-muted" />
                    </div>
                    {isOpenedByAgent(tab) && (
                      <span className="absolute bottom-2 left-2 rounded-full bg-brand/10 px-2 py-0.5 text-[length:var(--font-size-xs)] font-medium text-brand">
                        <Trans>Opened by agent</Trans>
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 border-t px-3 py-2">
                    <p className="truncate text-sm font-medium">{title}</p>
                    <p className="truncate text-xs text-muted-foreground">{URL.parse(tab.browser.url)?.host ?? ''}</p>
                  </div>
                </button>
                <button
                  type="button"
                  aria-label={t`Close tab ${title}`}
                  onClick={() => onClose(tab.id)}
                  className="absolute top-2 right-2 grid size-6 cursor-pointer place-items-center rounded-full border bg-background text-muted-foreground"
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              </li>
            )
          })}
        </ul>
        <SheetFooter className="flex-row items-center justify-between border-t px-4 py-3 pb-[max(0.75rem,var(--safe-area-bottom-padding,0px))]">
          <Button variant="ghost" className="text-destructive" onClick={dismissAfter(onCloseAll)}>
            <Trans>Close all</Trans>
          </Button>
          <Button variant="secondary" className="rounded-full" onClick={dismissAfter(onNewTab)}>
            <Plus aria-hidden="true" />
            <Trans>New page</Trans>
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
