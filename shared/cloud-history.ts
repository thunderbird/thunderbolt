/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** One expanded sidebar page. The list API never returns chat titles or message bodies. */
export const cloudHistoryPageSize = 20
export type CloudHistoryPage = {
  items: { id: string; lastActivityId: string }[]
  total: number
}
