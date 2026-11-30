/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { MemberOrgSkill } from '@shared/org-skills'
import type { MemberGroups } from './access'

/** The org skills the member may use. Empty until org skills land; then every enabled, live one. */
export const listMemberSkills = async (
  _database: QueryableDatabase,
  _groups: MemberGroups,
): Promise<MemberOrgSkill[]> => []
