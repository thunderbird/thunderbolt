/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { usageUserIdMaxLength } from './timestamp-bounds'
import {
  usageQuotaPatchSchema,
  usageQuotaSettingsSchema,
  resetUsageQuotaSchema,
  resolveUsageRequestSchema,
} from './usage-quota-schemas'

describe('usage quota contracts', () => {
  it('requires a complete settings read and a nonempty patch of safe positive cents or null', () => {
    const settings = {
      anonymousFiveHourCents: 1,
      anonymousSevenDayCents: null,
      registeredFiveHourCents: Number.MAX_SAFE_INTEGER,
      registeredSevenDayCents: 2,
    }
    expect(usageQuotaSettingsSchema.parse(settings)).toEqual(settings)
    expect(usageQuotaSettingsSchema.safeParse({ anonymousFiveHourCents: null }).success).toBe(false)
    expect(usageQuotaPatchSchema.parse({ anonymousFiveHourCents: null })).toEqual({ anonymousFiveHourCents: null })
    for (const patch of [
      {},
      { unknown: 1 },
      { anonymousFiveHourCents: 1, unknown: 1 },
      ...[undefined, 0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1, '1'].map((registeredFiveHourCents) => ({
        registeredFiveHourCents,
      })),
    ]) {
      expect(usageQuotaPatchSchema.safeParse(patch).success).toBe(false)
    }
  })
  it('requires a specific target and a known window, even for an organization', () => {
    const target = { kind: 'organization' } as const
    for (const window of ['5h', '7d', 'month', 'all'] as const) {
      expect(resetUsageQuotaSchema.parse({ target, window })).toEqual({ target, window })
    }
    for (const window of [undefined, null, 'week']) {
      expect(resetUsageQuotaSchema.safeParse({ target, window }).success).toBe(false)
    }
    for (const invalid of [
      undefined,
      {},
      { ...target, userId: 'u' },
      ...['', 'a\0b', 'x'.repeat(usageUserIdMaxLength + 1)].map((userId) => ({ kind: 'member', userId })),
    ]) {
      expect(resetUsageQuotaSchema.safeParse({ target: invalid, window: 'all' }).success).toBe(false)
    }
    expect(
      resetUsageQuotaSchema.safeParse({
        target: { kind: 'member', userId: 'x'.repeat(usageUserIdMaxLength) },
        window: '5h',
      }).success,
    ).toBe(true)
  })
  it('takes an amount only for a raise', () => {
    for (const value of [{ action: 'raise', limitCents: 1 }, { action: 'reset' }, { action: 'dismiss' }] as const) {
      expect(resolveUsageRequestSchema.parse(value)).toEqual(value)
    }
    for (const value of [
      { action: 'raise' },
      { action: 'raise', limitCents: 0 },
      { action: 'raise', limitCents: 1.5 },
      { action: 'reset', limitCents: 1 },
      { action: 'dismiss', limitCents: 1 },
      { action: 'grant' },
    ]) {
      expect(resolveUsageRequestSchema.safeParse(value).success).toBe(false)
    }
  })
})
