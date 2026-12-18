/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState, type RefObject } from 'react'

type Sheet = 'tabs' | 'menu' | null

/** What the Android browser chrome has open: a sheet over the page, or the address being edited under the bar. */
export const useMobileBrowserChromeState = (addressRef: RefObject<HTMLInputElement | null>) => {
  const [sheet, setSheet] = useState<Sheet>(null)
  const [editingAddress, setEditingAddress] = useState(false)
  return {
    sheet,
    showTabs: () => setSheet('tabs'),
    showMenu: () => setSheet('menu'),
    closeSheet: () => setSheet(null),
    editingAddress,
    editAddress: () => {
      setEditingAddress(true)
      // The row mounts with this render, so focus it once it is there.
      requestAnimationFrame(() => {
        addressRef.current?.focus()
        addressRef.current?.select()
      })
    },
    stopEditingAddress: () => setEditingAddress(false),
  }
}
