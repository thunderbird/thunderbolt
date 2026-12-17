/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import type { ReactNode } from 'react'

import { ResponsivePopover } from '@/components/ui/responsive-popover'
import { useIsMobile } from '@/hooks/use-mobile'

import { retentionTitle } from './retention-copy'
import { RetentionPicker, type RetentionPickerProps } from './retention-picker'
import { RetentionPill } from './retention-triggers'

type RetentionPopoverProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  picker: RetentionPickerProps
  /** Extra actions under the picker. */
  footer?: ReactNode
}

/**
 * Header pill that opens the picker in place. A popover rather than a menu:
 * the content is a small form (a radio group plus a segmented control), and
 * choices apply live without closing it. Mobile gets the shared drawer card.
 */
export const RetentionPopover = ({ open, onOpenChange, picker, footer }: RetentionPopoverProps) => {
  const { i18n } = useLingui()
  const { isMobile } = useIsMobile()
  const title = i18n._(retentionTitle)

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      trigger={<RetentionPill retention={picker.value} />}
      desktopMenu={{ align: 'end', className: 'w-80 p-1.5' }}
    >
      <div className="flex flex-col pt-1.5 max-md:px-2 max-md:pb-3 max-md:pt-0">
        <RetentionPicker
          {...picker}
          heading={isMobile ? undefined : <p className="text-[length:var(--font-size-sm)] font-medium">{title}</p>}
        />
        {footer}
      </div>
    </ResponsivePopover>
  )
}
