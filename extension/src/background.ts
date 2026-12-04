/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { tabAccessGrantedMessage } from './messages'

// The click is handled here rather than with Chrome's `openPanelOnActionClick`: letting Chrome
// open the panel itself does not grant `activeTab`, so the panel could never read the page. An
// `onClicked` handler always receives the grant. Chrome's behaviour is set explicitly because
// earlier builds turned it on, and Chrome keeps that across updates.
if (__BROWSER__ === 'chrome') {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })
  })
}

/** Chrome's side panel or Firefox's sidebar. Both must open inside the click's user gesture. */
const openPanel = (tab: chrome.tabs.Tab) => {
  if (__BROWSER__ === 'firefox') {
    browser.sidebarAction.open()
    return
  }
  chrome.sidePanel.open({ windowId: tab.windowId })
}

chrome.action.onClicked.addListener((tab) => {
  // Called before anything is awaited, so the open stays inside the user gesture.
  openPanel(tab)
  // An already-open panel learns it can now read the tab. With no panel listening yet the
  // message has no receiver and rejects; a panel that opens reads the tab when it mounts.
  chrome.runtime.sendMessage(tabAccessGrantedMessage).catch(() => undefined)
})
