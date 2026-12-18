/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useDatabase } from '@/contexts'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { orgPoliciesTable } from '@/db/tables'
import { resolveOrgPolicies, type OrgPolicyValues } from '@shared/org-policies'

const toPolicyRows = (rows: { id: string; value: string }[]) => rows.map(({ id, value }) => ({ key: id, value }))

const selectOrgPolicyRows = (db: AnyDrizzleDatabase) => db.select().from(orgPoliciesTable)

/**
 * The org's policies as the member's device last stored them. A missing row reads as its default, so
 * an empty table (before the first refresh, or after sign-out cleared it) reads as every default.
 */
export const getOrgPolicies = async (db: AnyDrizzleDatabase): Promise<OrgPolicyValues> =>
  resolveOrgPolicies(toPolicyRows(await selectOrgPolicyRows(db)))

/** Live hook for the org's policies. They hide member UI only. */
export const useOrgPolicies = (): OrgPolicyValues => {
  const db = useDatabase()
  const { data = [] } = useQuery({
    queryKey: ['org-policies'],
    query: toCompilableQuery(selectOrgPolicyRows(db)),
  })
  return resolveOrgPolicies(toPolicyRows(data))
}
