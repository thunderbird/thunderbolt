/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSyncExternalStore } from 'react'

import { useIsMobile } from '@/hooks/use-mobile'

/**
 * How the Settings modal arranges its navigation:
 * - `split`: the section sidebar beside the open section.
 * - `compact`: a desktop window too narrow for both; the section list is its own screen and each
 *   section opens full width with a link back to it. Desktop sizing and the framed modal stay.
 * - `phone`: the full-screen phone layout, with touch sizing and the floating header.
 */
export type SettingsLayout = 'split' | 'compact' | 'phone'

/**
 * Below this window width the sidebar leaves too little room for a section's controls. This is a
 * desktop breakpoint, not the mobile one: it applies in the desktop app too, whose layout never goes mobile.
 */
const compactBreakpoint = 860

let compactMediaQuery: MediaQueryList | undefined

/** Reuse the browser's live query across subscribers and snapshot reads. */
const mql = () => (compactMediaQuery ??= window.matchMedia(`(max-width: ${compactBreakpoint - 1}px)`))

const subscribe = (callback: () => void) => {
  const mediaQuery = mql()
  mediaQuery.addEventListener('change', callback)
  return () => mediaQuery.removeEventListener('change', callback)
}

const getSnapshot = () => mql().matches

/** The Settings modal's layout for the current window. */
export const useSettingsLayout = (): SettingsLayout => {
  const { isMobile } = useIsMobile()
  const isCompact = useSyncExternalStore(subscribe, getSnapshot)
  if (isMobile) {
    return 'phone'
  }
  return isCompact ? 'compact' : 'split'
}
