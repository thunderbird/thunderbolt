/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { MobileActionSheet } from '@/components/ui/mobile-action-sheet'

export type MobileBrowserMenuItem = {
  id: string
  icon: LucideIcon
  label: string
  disabled?: boolean
  onSelect: () => void
}

type MobileBrowserMenuSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  items: MobileBrowserMenuItem[]
}

/** The page's actions that have no room in the top bar: navigating, new and pinned tabs. */
export const MobileBrowserMenuSheet = ({ open, onOpenChange, items }: MobileBrowserMenuSheetProps) => {
  const { t } = useLingui()
  return (
    <MobileActionSheet open={open} onOpenChange={onOpenChange} title={t`Browser menu`}>
      <ul className="flex flex-col">
        {items.map(({ id, icon: Icon, label, disabled, onSelect }) => (
          <li key={id}>
            <Button
              variant="ghost"
              disabled={disabled}
              className="h-[var(--touch-height-xl)] w-full justify-start gap-3 rounded-xl px-3"
              onClick={() => {
                onOpenChange(false)
                onSelect()
              }}
            >
              <Icon className="size-5 text-muted-foreground" />
              {label}
            </Button>
          </li>
        ))}
      </ul>
    </MobileActionSheet>
  )
}
