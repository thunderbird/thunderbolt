/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgUsageQuota } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { UsageQuotaSettings } from '@shared/admin-api'

/** Create the test org's quota row or change just the specified limits. */
export const setUsageQuotas = async (database: QueryableDatabase, settings: Partial<UsageQuotaSettings>) => {
  const insert = database.insert(orgUsageQuota).values({ orgId: getCurrentOrganizationId(), ...settings })
  if (Object.keys(settings).length === 0) {
    await insert.onConflictDoNothing()
    return
  }
  await insert.onConflictDoUpdate({ target: orgUsageQuota.orgId, set: settings })
}
