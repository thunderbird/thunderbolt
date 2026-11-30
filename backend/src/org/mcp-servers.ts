/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { MemberOrgMcpServer } from '@shared/org-connections'
import type { MemberGroups } from './access'

/** The org MCP servers the member may use. Empty until org MCP servers land; then every enabled, live one. */
export const listMemberMcpServers = async (
  _database: QueryableDatabase,
  _groups: MemberGroups,
): Promise<MemberOrgMcpServer[]> => []
