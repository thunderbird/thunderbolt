/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { EllipsisVertical, Lock, MousePointer2, X } from 'lucide-react'
import { BrowserToolbarButton } from '@/content-view/browser-toolbar-button'
import { useFormatters } from '@/i18n/use-formatters'

type MobileBrowserBarProps = {
  title: string
  /** The site's domain, shown under the title; null when the page has none, such as an artifact. */
  host: string | null
  secure: boolean
  tabCount: number
  picking: boolean
  /** Picking is unavailable on a blank page, and while the agent is driving. */
  pickDisabled: boolean
  onClose: () => void
  onEditAddress: () => void
  onTogglePicker: () => void
  onShowTabs: () => void
  onShowMenu: () => void
}

/** The Android browser's top bar: close, what is open, the element picker, the tab count and the page menu. */
export const MobileBrowserBar = ({
  title,
  host,
  secure,
  tabCount,
  picking,
  pickDisabled,
  onClose,
  onEditAddress,
  onTogglePicker,
  onShowTabs,
  onShowMenu,
}: MobileBrowserBarProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const badge = formatters.number(tabCount)
  return (
    // Opaque and above the dialog's top scrim, which would otherwise fade the bar.
    <div
      data-mobile-browser-bar
      className="relative z-20 flex shrink-0 items-center gap-0.5 border-b bg-muted px-1 py-1"
    >
      <BrowserToolbarButton label={t`Close browser`} className="size-10" onClick={onClose}>
        <X className="size-5" />
      </BrowserToolbarButton>
      <button
        type="button"
        aria-label={t`Edit address`}
        onClick={onEditAddress}
        className="flex min-w-0 flex-1 cursor-pointer flex-col justify-center rounded-lg px-2 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="truncate text-[length:var(--font-size-body)] font-medium leading-tight">{title}</span>
        {host && (
          <span className="flex items-center gap-1 text-[length:var(--font-size-xs)] leading-tight text-muted-foreground">
            {secure && <Lock aria-hidden="true" className="size-3 shrink-0" />}
            <span className="truncate">{host}</span>
          </span>
        )}
      </button>
      <BrowserToolbarButton
        label={picking ? t`Cancel element selection` : t`Select element on page`}
        aria-pressed={picking}
        disabled={pickDisabled}
        className="size-10 aria-pressed:bg-agent/15 aria-pressed:text-agent"
        onClick={onTogglePicker}
      >
        <MousePointer2 className="size-5" />
      </BrowserToolbarButton>
      <BrowserToolbarButton label={t`Show tabs`} className="size-10" onClick={onShowTabs}>
        <span
          aria-hidden="true"
          className="grid h-6 min-w-6 place-items-center rounded-md border-2 border-current px-1 text-[length:var(--font-size-xs)] font-semibold leading-none"
        >
          {badge}
        </span>
      </BrowserToolbarButton>
      <BrowserToolbarButton label={t`More options`} className="size-10" onClick={onShowMenu}>
        <EllipsisVertical className="size-5" />
      </BrowserToolbarButton>
    </div>
  )
}
