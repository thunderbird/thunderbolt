/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import type { MemberOrgModel } from '@shared/org-models'
import type { MemberGroups } from './access'

/** The org models the member may use. Empty until org models land; then every enabled, live one on an enabled connection. */
export const listMemberModels = async (
  _database: QueryableDatabase,
  _groups: MemberGroups,
): Promise<MemberOrgModel[]> => []

/** The catalog slugs the admin turned off, for every caller, anonymous ones included. Empty until the catalog switches land. */
export const listDisabledCatalogModels = async (_database: QueryableDatabase): Promise<string[]> => []
