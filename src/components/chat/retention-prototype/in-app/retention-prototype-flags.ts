/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

import { isPrPreview } from '@/lib/platform'

/** A PR's preview stack (`preview-deploy.yml`); Render's PR previews are matched by `isPrPreview`. */
const prStackHostRegex = /^app-pr-\d+\.preview\.thunderbolt\.io$/

/** Whether the app is served from any PR preview, where shared links should open into the prototype. */
const isAnyPrPreview = (): boolean =>
  isPrPreview() || (typeof window !== 'undefined' && prStackHostRegex.test(window.location.hostname))

/**
 * Dev-only switches for showing the retention prototype inside the real app.
 * Kept out of the app's local-settings store on purpose: this is design
 * scaffolding, toggled from the sidebar's prototype menu or Dev Settings, and
 * never reachable in production: dev builds and PR previews only.
 */
/**
 * Where a new session goes incognito, for comparing the three in testing:
 * a Saved / Incognito switch above the composer, the header's retention menu
 * alone, or a "Go incognito" button beside that menu.
 */
export type IncognitoEntry = 'switch' | 'menu' | 'button'

export const incognitoEntries: readonly IncognitoEntry[] = ['switch', 'menu', 'button']

/**
 * What the sidebar does during an incognito session: step aside for a focus
 * mode (Claude's approach) or stay put (ChatGPT's Temporary chat).
 */
export type IncognitoSidebar = 'hidden' | 'visible'

export const incognitoSidebars: readonly IncognitoSidebar[] = ['hidden', 'visible']

type RetentionPrototypeFlags = {
  enabled: boolean
  entry: IncognitoEntry
  sidebar: IncognitoSidebar
  setEnabled: (enabled: boolean) => void
  setEntry: (entry: IncognitoEntry) => void
  setSidebar: (sidebar: IncognitoSidebar) => void
}

export const useRetentionPrototypeFlags = create<RetentionPrototypeFlags>()(
  persist(
    (set) => ({
      // On by default in a PR preview, so a shared link opens straight into the prototype.
      enabled: isAnyPrPreview(),
      entry: 'switch',
      sidebar: 'hidden',
      setEnabled: (enabled) => set({ enabled }),
      setEntry: (entry) => set({ entry }),
      setSidebar: (sidebar) => set({ sidebar }),
    }),
    {
      name: 'thunderbolt-retention-prototype',
      storage: createJSONStorage(() => localStorage),
      partialize: ({ enabled, entry, sidebar }) => ({ enabled, entry, sidebar }),
      // Version 2 dropped the incognito look choice; 3 added the entry choice; 4 the sidebar choice.
      version: 4,
      migrate: (persisted) => {
        const state = persisted as Partial<Pick<RetentionPrototypeFlags, 'enabled' | 'entry' | 'sidebar'>>
        return {
          enabled: state.enabled ?? isAnyPrPreview(),
          entry: incognitoEntries.find((entry) => entry === state.entry) ?? 'switch',
          sidebar: incognitoSidebars.find((sidebar) => sidebar === state.sidebar) ?? 'hidden',
        }
      },
    },
  ),
)

/** Whether this build may show design prototypes: dev builds and PR preview deploys, never production. */
export const prototypesAvailable = (): boolean => import.meta.env.DEV || isAnyPrPreview()

/** True where prototypes are available and the retention prototype is switched on. */
export const useRetentionPrototypeEnabled = (): boolean => {
  const enabled = useRetentionPrototypeFlags((state) => state.enabled)
  return prototypesAvailable() && enabled
}
