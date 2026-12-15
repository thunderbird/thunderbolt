/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useCallback, useRef } from 'react'

/**
 * For surfaces opened without a trigger element of their own (detail panels opened from a "+" or a row, the
 * search palette): remembers what had focus when `open` turned true, including a surface that is already open
 * on its first render (a lazy panel that mounts after its code loads). Returns a function that focuses the
 * opener again, but only when focus was lost: it sits on the page body, or inside `container` (the closing
 * surface). Focus that something else claimed, such as a field or a dialog a command opened, stays put.
 *
 * The opener is read during render because a native `autoFocus` inside the surface moves focus during
 * commit, before an effect could see it.
 */
export const useFocusReturn = (open: boolean) => {
  const previousOpenRef = useRef(false)
  const openerRef = useRef<Element | null>(null)
  if (open && !previousOpenRef.current) {
    openerRef.current = document.activeElement
  }
  previousOpenRef.current = open

  return useCallback((container?: Element | null) => {
    const opener = openerRef.current
    const focused = document.activeElement
    const focusLost = !focused || focused === document.body || Boolean(container?.contains(focused))
    if (focusLost && opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
      opener.focus()
    }
  }, [])
}
