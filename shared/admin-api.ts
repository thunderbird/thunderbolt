/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The changes to a user's own connections that happen only on the device, and so are client-reported. */
export const connectionEventActions = [
  'user_connection.added',
  'user_connection.updated',
  'user_connection.removed',
  'user_connection.credential_replaced',
] as const

/** What a client-reported connection event can be about. */
export const connectionEventTargetTypes = ['provider_connection', 'mcp_server', 'integration'] as const
