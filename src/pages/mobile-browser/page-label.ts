/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PageSession } from '../page-store'

/** The domain a page is on, or null when it has none: a blank tab, or a document such as an artifact. */
export const pageHost = (session: PageSession): string | null => URL.parse(session.browser.url)?.hostname || null

/** What a tab is called: its pinned name, else what the page calls itself, else where it is. */
export const pageTitle = (
  session: PageSession,
  labels: { newTab: string; untitled: string },
  pinnedTitle?: string,
): string => {
  if (pinnedTitle) {
    return pinnedTitle
  }
  if (session.browser.url === 'about:blank') {
    return labels.newTab
  }
  return session.browser.title || session.page.title || pageHost(session) || labels.untitled
}
