/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { MemberOrgAgent } from '@shared/org-agents'
import type { MemberGroups } from './access'

/**
 * The org agents the member may use. Empty until org agents land; then the enabled, live agents the
 * deployment ships, plus the admin's ones granted to one of their groups. `request` builds a
 * Haystack agent's URL, which isn't stored.
 */
export const listMemberAgents = async (
  _database: QueryableDatabase,
  _groups: MemberGroups,
  _request: Request,
): Promise<MemberOrgAgent[]> => []
