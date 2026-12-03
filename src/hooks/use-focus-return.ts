/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useCallback, useEffect, useRef } from 'react'

/**
 * For surfaces opened without a trigger element of their own (detail panels opened from a "+" or a row):
 * remembers what had focus when `open` turned true and returns a function that focuses it again, if it is
 * still in the document.
 *
 * The opener is read during render because a native `autoFocus` inside the surface moves focus during
 * commit, before an effect could see it.
 */
export const useFocusReturn = (open: boolean) => {
  const previousOpenRef = useRef(open)
  const openerRef = useRef<Element | null>(null)
  if (open && !previousOpenRef.current) {
    openerRef.current = document.activeElement
  }

  useEffect(() => {
    previousOpenRef.current = open
  }, [open])

  return useCallback(() => {
    const opener = openerRef.current
    if (opener instanceof HTMLElement && opener.isConnected) {
      opener.focus()
    }
  }, [])
}
