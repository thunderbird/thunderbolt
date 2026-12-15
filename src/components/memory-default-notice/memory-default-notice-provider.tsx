/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useContext, type ReactNode } from 'react'
import { useMemoryDefaultNoticeState } from './use-memory-default-notice-state'

type MemoryDefaultNoticeContextValue = ReturnType<typeof useMemoryDefaultNoticeState>

/** Outside the provider the notice never shows. */
export const MemoryDefaultNoticeContext = createContext<MemoryDefaultNoticeContextValue>({
  isOpen: false,
  dismiss: async () => {},
  openSettings: async () => {},
})

/**
 * Holds the notice's state above the layouts. Each layout renders the banner in its own column, so state kept there
 * would restart on every switch between chat and settings, and re-read onboarding mid-session.
 */
export const MemoryDefaultNoticeProvider = ({ children }: { children: ReactNode }) => (
  <MemoryDefaultNoticeContext.Provider value={useMemoryDefaultNoticeState()}>
    {children}
  </MemoryDefaultNoticeContext.Provider>
)

export const useMemoryDefaultNotice = (): MemoryDefaultNoticeContextValue => useContext(MemoryDefaultNoticeContext)
