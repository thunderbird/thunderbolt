/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { resultRows } from '@/db/result-rows'
import { orgUsageQuota, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { UsageQuotaSettings } from '@shared/admin-api'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'

const legacyKeys = {
  anonymousFiveHour: 'INFERENCE_QUOTA_ANONYMOUS_5H_CENTS',
  anonymousSevenDay: 'INFERENCE_QUOTA_ANONYMOUS_7D_CENTS',
  registeredFiveHour: 'INFERENCE_QUOTA_REGISTERED_5H_CENTS',
  registeredSevenDay: 'INFERENCE_QUOTA_REGISTERED_7D_CENTS',
}

/** Import the former limits once if an organization, a user or a configured limit predates this boot. */
export const seedUsageQuotas = async (
  database: Pick<typeof DbType, 'transaction'>,
  { organizationCreated }: { organizationCreated: boolean },
  env: Record<string, string | undefined>,
) =>
  database.transaction(async (tx) => {
    const orgId = getCurrentOrganizationId()
    const created = resultRows(
      await tx.execute(sql`
        insert into org_usage_quota (org_id) values (${orgId})
        on conflict (org_id) do nothing returning org_id
      `),
    )
    if (created.length === 0) {
      return
    }

    if (organizationCreated && Object.values(legacyKeys).every((key) => env[key] === undefined)) {
      const [existingUser] = await tx
        .select({ exists: sql`1` })
        .from(user)
        .limit(1)
      if (!existingUser) {
        return
      }
    }

    const cents = (key: string, fallback: number) => {
      const result = z.coerce.number().int().positive().default(fallback).safeParse(env[key])
      if (!result.success) {
        throw new Error(`Invalid ${key}: expected a positive safe integer in cents`)
      }
      return result.data
    }
    await tx
      .update(orgUsageQuota)
      .set({
        anonymousFiveHourCents: cents(legacyKeys.anonymousFiveHour, 10),
        anonymousSevenDayCents: cents(legacyKeys.anonymousSevenDay, 60),
        registeredFiveHourCents: cents(legacyKeys.registeredFiveHour, 1500),
        registeredSevenDayCents: cents(legacyKeys.registeredSevenDay, 7500),
      })
      .where(eq(orgUsageQuota.orgId, orgId))
  })

/** Null means the public server has not initialized quotas yet. An all-off row is initialized. */
export const getUsageQuotaSettings = async (database: QueryableDatabase): Promise<UsageQuotaSettings | null> => {
  const [settings] = await database
    .select({
      anonymousFiveHourCents: orgUsageQuota.anonymousFiveHourCents,
      anonymousSevenDayCents: orgUsageQuota.anonymousSevenDayCents,
      registeredFiveHourCents: orgUsageQuota.registeredFiveHourCents,
      registeredSevenDayCents: orgUsageQuota.registeredSevenDayCents,
    })
    .from(orgUsageQuota)
    .where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
  return settings ?? null
}
