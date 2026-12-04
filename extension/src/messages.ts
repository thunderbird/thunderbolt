/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Sent by the background script after a toolbar click grants `activeTab`. */
export const tabAccessGrantedMessage = { type: 'tab-access-granted' } as const

export const isTabAccessGranted = (message: unknown): boolean =>
  typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'tab-access-granted'
