/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** An org skill as a member's app sees it. `name` is the slash slug. */
export type MemberOrgSkill = {
  id: string
  name: string
  label: string | null
  description: string | null
  instruction: string
}
