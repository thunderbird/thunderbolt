/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const originRejection = /forbidden|origin/i

/**
 * Turns a caught error into panel copy. An origin rejection names this extension's origin, since
 * Firefox and Safari assign it per install and it can't be known before the extension runs.
 */
export const describeError = (error: unknown, origin: string): string => {
  const message = error instanceof Error ? error.message : String(error)
  if (!originRejection.test(message)) {
    return message
  }
  return `${message}. The backend doesn't accept this extension's origin, ${origin}. Add it to CORS_ORIGINS and TRUSTED_ORIGINS and restart the backend.`
}
