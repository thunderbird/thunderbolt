/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The `code` our backend puts in a 401 body when the session is gone. The web and CLI checks for
 * an expired session look for it, so a provider's 401 relayed through the backend does not count.
 */
export const sessionRejectedCode = 'UNAUTHENTICATED'
