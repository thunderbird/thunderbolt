/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useSyncExternalStore } from 'react'
import { browserController } from '@/browser/browser-controller'

/**
 * Whether an agent is driving this tab right now, or its control was paused so the user can drive. Pausing applies
 * to every tab, as the agent's page control is shared.
 */
export const useAgentBrowsing = (tabId: string | undefined) => {
  const { busyTabId, paused, activity } = useSyncExternalStore(browserController.subscribe, browserController.getState)
  return { driving: !paused && tabId !== undefined && busyTabId === tabId, paused, activity }
}

export type AgentBrowsing = ReturnType<typeof useAgentBrowsing>
