/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { withoutBidiControls } from '@/lib/safe-file-name'
import { cn } from '@/lib/utils'
import { Plus, X } from 'lucide-react'
import type { PreviewTab, PreviewTabs } from './preview-tabs'

type PreviewTabStripProps = {
  tabs: PreviewTabs
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
}

/** A tab's page title, else its host. */
const pageLabel = (tab: PreviewTab): string | null => {
  if (tab.title) {
    return withoutBidiControls(tab.title)
  }
  return URL.canParse(tab.url) ? new URL(tab.url).host : null
}

/** The preview's open pages, with a button for a new blank tab. */
export const PreviewTabStrip = ({ tabs, onSelect, onClose, onNew }: PreviewTabStripProps) => {
  const { t } = useLingui()

  return (
    <div className="flex min-w-0 items-center gap-1">
      <div role="tablist" aria-label={t`Open pages`} className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.tabs.map((tab) => {
          const active = tab.id === tabs.activeTabId
          const label = pageLabel(tab) ?? t`New tab`
          return (
            <div
              key={tab.id}
              className={cn(
                'group flex h-8 min-w-16 max-w-48 shrink-0 items-center rounded-md text-[length:var(--font-size-sm)]',
                active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/50',
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                title={tab.url || label}
                onClick={() => onSelect(tab.id)}
                className="min-w-0 flex-1 truncate py-1 pl-2 text-left"
              >
                {label}
              </button>
              <button
                type="button"
                aria-label={t`Close ${label}`}
                onClick={() => onClose(tab.id)}
                className="mx-1 flex size-5 shrink-0 items-center justify-center rounded-md opacity-60 hover:bg-background/60 hover:opacity-100"
              >
                <X className="size-3" />
              </button>
            </div>
          )
        })}
      </div>
      <Button
        onClick={onNew}
        variant="ghost"
        size="icon"
        className="h-8 w-8 shrink-0 rounded-full"
        title={t`New tab`}
        aria-label={t`New tab`}
      >
        <Plus className="size-4" />
      </Button>
    </div>
  )
}
