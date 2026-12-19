/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type MobileBrowserTabCardProps = {
  title: string
  host: string | null
  active: boolean
  openedByAgent: boolean
  onSelect: () => void
  onClose: () => void
}

/**
 * One open tab in the tab list: a stand-in for its page above its name and site. A page cannot be captured on mobile,
 * so the stand-in is a few skeleton lines rather than a picture of it.
 */
export const MobileBrowserTabCard = ({
  title,
  host,
  active,
  openedByAgent,
  onSelect,
  onClose,
}: MobileBrowserTabCardProps) => {
  const { t } = useLingui()
  return (
    <li className="relative">
      <button
        type="button"
        aria-current={active}
        className={cn(
          'flex w-full cursor-pointer flex-col overflow-hidden rounded-xl border-2 bg-card text-left shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
          active ? 'border-agent' : 'border-transparent',
        )}
        onClick={onSelect}
      >
        <span className="relative block aspect-[5/4] border-b px-3 pt-3">
          {/* The right inset keeps the lines clear of the close button that sits over this corner. */}
          <span aria-hidden className="flex flex-col gap-1.5 pr-6">
            <span className="h-2 w-3/5 rounded-full bg-muted-foreground/30" />
            <span className="h-1.5 w-full rounded-full bg-muted-foreground/20" />
            <span className="h-1.5 w-5/6 rounded-full bg-muted-foreground/20" />
            <span className="h-1.5 w-1/2 rounded-full bg-muted-foreground/20" />
          </span>
          {openedByAgent && (
            <span className="absolute bottom-2 left-2 rounded-full bg-agent/15 px-2.5 py-1 text-[length:var(--font-size-xs)] font-semibold text-agent">
              <Trans>Opened by agent</Trans>
            </span>
          )}
        </span>
        <span className="block min-h-14 px-3 py-2.5">
          <span className="block truncate text-[length:var(--font-size-sm)] font-semibold">{title}</span>
          {host && (
            <span className="block truncate text-[length:var(--font-size-xs)] text-muted-foreground">{host}</span>
          )}
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t`Close tab ${title}`}
        className="absolute right-2 top-2 size-6 rounded-full bg-muted text-muted-foreground after:absolute after:-inset-2 after:content-['']"
        onClick={onClose}
      >
        <X className="size-3.5" />
      </Button>
    </li>
  )
}
