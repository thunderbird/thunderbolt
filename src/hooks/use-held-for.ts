/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'

/**
 * `value`, but once it turns false it stays true for `ms` more. Lets something that was held back wait for the
 * layout around it to stop moving (a scroll still following a reply, a card still opening) before it is released.
 */
export const useHeldFor = (value: boolean, ms: number): boolean => {
  const [held, setHeld] = useState(value)
  if (value && !held) {
    setHeld(true)
  }
  useEffect(() => {
    if (value || !held) {
      return
    }
    const timer = setTimeout(() => setHeld(false), ms)
    return () => clearTimeout(timer)
  }, [value, held, ms])
  return value || held
}
