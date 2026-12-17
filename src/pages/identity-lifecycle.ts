/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { clearAllBrowserProfiles } from '@/browser/browser-profile'
import { browserController } from '@/browser/browser-controller'
import { useAgentExecutionStore } from '@/agent-execution/store'
import { localAppController } from '@/local-apps/local-app-controller'
import { useLocalAppStore } from '@/local-apps/local-app-store'
import { isMobile } from '@/lib/platform'
import { mobilePage } from './adapters/mobile-page'
import { usePageStore } from './page-store'
import { localSavedPagesStore } from './local-saved-pages'
import { localSavedPageKeyPrefix } from './saved-page'

/** Close documents and subprocesses before another identity can use this app instance. */
export const clearPageIdentity = async (clearDeviceBindings: boolean) => {
  browserController.stop()
  usePageStore.setState({ sessions: [], activeId: null })
  const apps = Object.values(useLocalAppStore.getState().apps).filter((app) => !app.deletedAt)
  const stopped = await Promise.allSettled(apps.map((app) => localAppController.stop(app.id)))
  for (const result of stopped) {
    if (result.status === 'rejected') {
      console.error('Could not stop a local preview during sign-out', result.reason)
    }
  }
  if (clearDeviceBindings) {
    // Browser logins belong to the signed-in identity; a failure must not block the rest of sign-out.
    await clearAllBrowserProfiles().catch((error: unknown) =>
      console.error('Could not clear browser profiles during sign-out', error),
    )
    useLocalAppStore.setState({ apps: {} })
    useAgentExecutionStore.setState({ byThread: {}, byProject: {} })
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(localSavedPageKeyPrefix)) {
        localStorage.removeItem(key)
      }
    }
    localSavedPagesStore.refresh()
    if (isMobile()) {
      // Mobile page views share one native cookie/storage store that outlives the account.
      await mobilePage.clearData()
    }
  }
  browserController.resume()
}
