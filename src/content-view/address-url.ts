/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isSafeUrl } from '@/lib/url-utils'

const hasScheme = /^[a-z][a-z\d+.-]*:/i

/**
 * The http(s) URL the preview's address field should load for `input`, or null
 * when it isn't one. A bare host such as `example.com/docs` gets `https://`, as
 * in a browser's address bar.
 */
export const toAddressUrl = (input: string): string | null => {
  const trimmed = input.trim()
  if (!trimmed || /\s/.test(trimmed)) {
    return null
  }
  const candidate = hasScheme.test(trimmed) && !/^[^/:]+:\d+/.test(trimmed) ? trimmed : `https://${trimmed}`
  return isSafeUrl(candidate) ? new URL(candidate).href : null
}
