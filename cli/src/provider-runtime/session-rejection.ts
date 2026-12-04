/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { sessionRejectedCode } from '../../../shared/session-rejected.ts'

/**
 * Whether our backend rejected the account credential. Its auth gate answers a dead
 * session with a 401 carrying {@link sessionRejectedCode}. A provider 401 the backend
 * relays, a 403, or an edge proxy's error page leaves the stored session alone. Reads a
 * clone so the caller keeps the body.
 */
export const isSessionRejection = async (response: Response): Promise<boolean> => {
  if (response.status !== 401) return false
  try {
    const body = (await response.clone().json()) as { readonly code?: string } | null
    return body?.code === sessionRejectedCode
  } catch {
    return false
  }
}
