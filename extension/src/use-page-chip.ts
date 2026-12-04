/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState } from 'react'
import { type ActiveTab, readPage } from './page-context'
import { useActiveTab } from './use-active-tab'

const tabKey = (tab: ActiveTab) => `${tab.id}:${tab.url}`

/**
 * The "Ask about this page" chip: on by default for each page, and switched off per page.
 * Keying the choice on tab and URL turns it back on when the user moves to another page,
 * without an effect to reset it.
 */
export const usePageChip = () => {
  const tab = useActiveTab()
  const [excludedKey, setExcludedKey] = useState<string | null>(null)
  const included = tab !== null && excludedKey !== tabKey(tab)

  return {
    tab,
    included,
    toggle: () => tab && setExcludedKey(included ? tabKey(tab) : null),
    readPage: async () => (tab && included ? readPage(tab.id) : null),
  }
}
