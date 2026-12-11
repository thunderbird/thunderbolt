/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeUrl } from '@/lib/url-utils'

/** One page in the preview's in-app browser. An empty `url` is a new tab waiting for an address. */
export type PreviewTab = {
  id: string
  /** The page the tab shows. Gecko keeps it in step with the page's own navigation. */
  url: string
  /**
   * Counts the addresses the user entered. Each one makes the engine load `url`, even an address the page was on
   * already, while the page's own navigation changes `url` without loading it again.
   */
  loadRequest?: number
  /** The page's title, once the engine reports one. */
  title?: string
  // What the engine reports about the page for the toolbar. Only Gecko reports these; with a Tauri webview they stay unset.
  canGoBack?: boolean
  canGoForward?: boolean
  /** Between the page's start and its stop. */
  loading?: boolean
  /** How far the load has come, from 0 to 100. */
  progress?: number
  /** Whether the connection is secure, once the engine has checked it. */
  security?: PreviewSecurity
  /** Why the page didn't load, until the next load starts. */
  loadError?: PreviewLoadError
  /**
   * The engine session whose page opened this tab. Gecko loads the tab with that page's permissions, never the app's,
   * so a page can't use a new tab to reach what it couldn't navigate to itself.
   */
  openerSession?: number
}

/** A page's request to open a link in a new tab: the link and the tab (and its engine session) it came from. */
export type PreviewNewTabRequest = { url: string; openerId: string; openerSession?: number }

export type PreviewSecurity = 'secure' | 'insecure'

/** Why a page didn't load, grouped by what the user can do about it. */
export type PreviewLoadError =
  | 'offline'
  | 'unknownHost'
  | 'connection'
  | 'certificate'
  | 'secureConnection'
  | 'dangerous'
  | 'blocked'
  | 'crashed'
  | 'other'

/** A browser toolbar's history and loading commands. */
export type PreviewNavigation = 'back' | 'forward' | 'reload' | 'stop'

export type PreviewTabs = { tabs: PreviewTab[]; activeTabId: string }

/** What a tab's engine reports about its page. */
export type PreviewPageChange = Partial<Omit<PreviewTab, 'id' | 'loadRequest'>>

/**
 * Opens `url` in a new active tab, or switches to the tab already showing it.
 * An empty `url` always opens a new tab.
 */
export const openTab = (current: PreviewTabs | null, url: string, id: string = crypto.randomUUID()): PreviewTabs => {
  const existing = url ? current?.tabs.find((tab) => tab.url === url) : undefined
  if (current && existing) {
    return { ...current, activeTabId: existing.id }
  }
  return { tabs: [...(current?.tabs ?? []), { id, url }], activeTabId: id }
}

/**
 * Opens a page's link in a new tab right after its opener without switching to it, as a browser does for a link
 * opened in a new tab. Never reuses an open tab: the user asked for another one. The page chose the URL, so anything
 * but http and https is ignored.
 */
export const openBackgroundTab = (
  current: PreviewTabs,
  { url, openerId, openerSession }: PreviewNewTabRequest,
  id: string = crypto.randomUUID(),
): PreviewTabs => {
  if (!isSafeUrl(url)) {
    return current
  }
  const tabs = [...current.tabs]
  tabs.splice(tabs.findIndex((tab) => tab.id === openerId) + 1, 0, { id, url, openerSession })
  return { ...current, tabs }
}

/** Closes a tab; closing the active one activates its neighbour. Null once the last tab is gone. */
export const closeTab = (current: PreviewTabs, id: string): PreviewTabs | null => {
  const index = current.tabs.findIndex((tab) => tab.id === id)
  const tabs = current.tabs.filter((tab) => tab.id !== id)
  if (tabs.length === 0) {
    return null
  }
  if (current.activeTabId !== id) {
    return { ...current, tabs }
  }
  return { tabs, activeTabId: tabs[Math.min(index, tabs.length - 1)].id }
}

/** Activates a tab. An unknown `id` leaves the tabs as they are. */
export const selectTab = (current: PreviewTabs, id: string): PreviewTabs =>
  current.tabs.some((tab) => tab.id === id) ? { ...current, activeTabId: id } : current

/** Applies what the tab's engine reported about its page. */
export const updateTab = (current: PreviewTabs, id: string, change: PreviewPageChange): PreviewTabs => ({
  ...current,
  tabs: current.tabs.map((tab) => (tab.id === id ? { ...tab, ...change } : tab)),
})

/** Loads an address the user entered in a tab, replacing its page. */
export const enterAddress = (current: PreviewTabs, id: string, url: string): PreviewTabs => ({
  ...current,
  tabs: current.tabs.map((tab) =>
    tab.id === id ? { ...tab, url, title: undefined, loadRequest: (tab.loadRequest ?? 0) + 1 } : tab,
  ),
})
