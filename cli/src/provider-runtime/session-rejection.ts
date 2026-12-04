/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Whether our backend rejected the account credential. Its auth gate answers a dead
 * session with 401 `UNAUTHENTICATED`, so a provider 401 the backend relays, a 403, or an
 * edge proxy's error page leaves the stored session alone. Reads a clone so the caller
 * keeps the body.
 */
export const isSessionRejection = async (response: Response): Promise<boolean> => {
  if (response.status !== 401) return false
  try {
    const body = (await response.clone().json()) as { readonly code?: string } | null
    return body?.code === 'UNAUTHENTICATED'
  } catch {
    return false
  }
}
