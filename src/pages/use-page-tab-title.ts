/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import type { PageSession } from './page-store'

/**
 * Resolves the label a browser tab or page card shows: a pinned page's own title, else what the page reports,
 * else its host. `pinnedTitles` maps a page id to the title it was saved under.
 */
export const usePageTabTitle = (pinnedTitles: ReadonlyMap<string, string>) => {
  const { t } = useLingui()
  return (session: PageSession) =>
    pinnedTitles.get(session.page.id) ??
    (session.browser.url === 'about:blank'
      ? t`New tab`
      : session.browser.title || session.page.title || URL.parse(session.browser.url)?.hostname || t`Page`)
}
