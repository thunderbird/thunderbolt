/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'
import { isTabAccessGranted } from './messages'
import { type ActiveTab, getActiveTab } from './page-context'

/** Tracks the readable tab beside the panel as the user switches tabs, navigates or grants access. */
export const useActiveTab = (): ActiveTab | null => {
  const [tab, setTab] = useState<ActiveTab | null>(null)

  useEffect(() => {
    const refresh = async () => setTab(await getActiveTab())
    const onUpdated = (_tabId: number, change: chrome.tabs.OnUpdatedInfo) => {
      if (change.status === 'complete' || change.title || change.url) {
        refresh()
      }
    }
    // A toolbar click grants access without any tab event, so the background script says so.
    const onMessage = (message: unknown) => {
      if (isTabAccessGranted(message)) {
        refresh()
      }
    }
    refresh()
    chrome.tabs.onActivated.addListener(refresh)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.runtime.onMessage.addListener(onMessage)
    window.addEventListener('focus', refresh)
    return () => {
      chrome.tabs.onActivated.removeListener(refresh)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.runtime.onMessage.removeListener(onMessage)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  return tab
}
