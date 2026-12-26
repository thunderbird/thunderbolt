/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Builds a desktop OAuth state that names the loopback port. The first script in index.html reads it
 * at `/oauth/callback` and hands the response to this device's listener. Random states are UUIDs or
 * base64url, which never contain a dot, so the prefix is unambiguous.
 */
export const createDesktopRelayState = (port: number, nonce: string): string => `loopback.${port}.${nonce}`
