/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSyncExternalStore } from 'react'
import { browserController, type AgentStep } from './browser-controller'

/** Whether the agent is driving a tab, the user has paused it, or neither. Pausing applies to every tab. */
export type AgentControl = 'idle' | 'working' | 'paused'

/** Read what the agent is doing to one tab, so chrome can show it and hand control back. */
export const useAgentControl = (tabId: string): AgentControl => {
  const state = useSyncExternalStore(browserController.subscribe, browserController.getState)
  if (state.paused) {
    return 'paused'
  }
  return state.busyTabId === tabId ? 'working' : 'idle'
}

/** What the agent is doing to one tab right now, or null while it is idle, paused or has not said. */
export const useAgentStep = (tabId: string): AgentStep | null => {
  const state = useSyncExternalStore(browserController.subscribe, browserController.getState)
  return state.paused || state.busyTabId !== tabId ? null : state.step
}

/** The chat whose agent turn is driving one tab, or null while it is idle or paused. Stop that chat to release the tab. */
export const useAgentChatId = (tabId: string): string | null => {
  const state = useSyncExternalStore(browserController.subscribe, browserController.getState)
  return state.paused || state.busyTabId !== tabId ? null : state.chatId
}
