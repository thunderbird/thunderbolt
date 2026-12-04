/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const tokenKey = 'authToken'

/** Reads the stored Better Auth bearer token, if the user has signed in. */
export const loadToken = async (): Promise<string | null> => {
  const stored = await chrome.storage.local.get(tokenKey)
  const token = stored[tokenKey]
  return typeof token === 'string' ? token : null
}

/** Persists the bearer token so the side panel stays signed in across browser restarts. */
export const saveToken = (token: string) => chrome.storage.local.set({ [tokenKey]: token })

/** Forgets the bearer token. */
export const clearToken = () => chrome.storage.local.remove(tokenKey)
