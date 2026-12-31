/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Client validation stays separate from the wire types. The server installs dependencies only under backend/.
import { z } from 'zod'
import type { ResetUsageQuotaBody, ResolveUsageRequestBody, UsageQuotaSettings } from './admin-api'
import { usageUserIdMaxLength } from './timestamp-bounds'
import { usageWindows } from './usage-limits'

const cents = z.int().positive()
const rollingLimit = cents.nullable()

export const usageQuotaSettingsSchema = z.strictObject({
  anonymousFiveHourCents: rollingLimit,
  anonymousSevenDayCents: rollingLimit,
  registeredFiveHourCents: rollingLimit,
  registeredSevenDayCents: rollingLimit,
}) satisfies z.ZodType<UsageQuotaSettings>

/** Omitted windows keep their current values. */
export const usageQuotaPatchSchema = usageQuotaSettingsSchema
  .partial()
  .refine((patch) => Object.values(patch).some((value) => value !== undefined))

export const resetUsageQuotaSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('member'),
      userId: z
        .string()
        .min(1)
        .max(usageUserIdMaxLength)
        .regex(/^[^\0]+$/),
    }),
    z.strictObject({ kind: z.literal('organization') }),
  ]),
  window: z.enum([...usageWindows, 'all']),
}) satisfies z.ZodType<ResetUsageQuotaBody>

export const resolveUsageRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('raise'), limitCents: cents }),
  z.strictObject({ action: z.literal('reset') }),
  z.strictObject({ action: z.literal('dismiss') }),
]) satisfies z.ZodType<ResolveUsageRequestBody>
