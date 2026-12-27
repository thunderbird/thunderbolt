/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useRef } from 'react'

/**
 * `value`, or the last non-null value once it turns null, so a dialog that closes keeps showing its last step while
 * it animates out rather than an empty card.
 */
export const useLastShown = <T>(value: T | null): T | null => {
  const last = useRef(value)
  if (value !== null) {
    last.current = value
  }
  return value ?? last.current
}
