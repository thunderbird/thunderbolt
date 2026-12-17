/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Monthly usage limits. A member's limit is their own, else the highest limit among their groups, else none. The
 * month is the UTC calendar month, and spend counts every metered turn of the member in it.
 */

/** The highest limit an admin can set, in cents: $1,000,000 a month. */
export const usageLimitMaxCents = 100_000_000

/** The share of the limit at which the member's meter turns to a warning. */
export const usageLimitWarningRatio = 0.8

/**
 * The error body that refuses a turn over the limit: the managed routes answer it with a 429, and the agent sockets
 * put it in the JSON-RPC error's `data`.
 */
export const usageLimitRefusal = { code: 'INFERENCE_QUOTA_EXCEEDED', window: 'month' } as const

/** The JSON-RPC error code of an agent socket's refusal; clients read `data`, never this number. */
export const usageLimitRpcCode = -32029

const nanoUsdPerCent = 10_000_000n

/** A limit in cents as nano-dollars, the unit of the ledger and of every cost on the wire. */
export const centsToNanoUsd = (cents: number): bigint => BigInt(cents) * nanoUsdPerCent

/** The share of the limit spent, as a fraction (1 or more once reached), or null without a limit. */
export const usageLimitRatio = (monthToDateNanoUsd: string, limitCents: number | null): number | null =>
  limitCents === null ? null : Number((BigInt(monthToDateNanoUsd) * 10_000n) / centsToNanoUsd(limitCents)) / 10_000

/**
 * The share of the limit spent as a whole percent from 0 to 100, for the meter's text and bar. Rounded down, so a
 * member still under the limit never reads 100%; the ratio is in steps of 1/10,000.
 */
export const usageLimitPercent = (ratio: number): number => Math.min(Math.floor(Math.round(ratio * 10_000) / 100), 100)

/** The start of the UTC calendar month after `now`'s: when the limit resets. */
export const nextMonthStartUtc = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))

/** The UTC calendar day the limit resets, as `YYYY-MM-DD`: a date-only string formats as that day in any time zone. */
export const nextMonthStartDayUtc = (now: Date): string => nextMonthStartUtc(now).toISOString().slice(0, 10)

/** A member's own limit, else the highest of their groups' limits, else no limit. */
export const effectiveMonthlyLimitCents = (memberCents: number | null, groupCents: readonly number[]): number | null =>
  memberCents ?? (groupCents.length > 0 ? Math.max(...groupCents) : null)

/** `GET /v1/org/usage`: the caller's own usage this month, or null when hidden from members or not a member. */
export type MemberUsage = {
  /** Nano-dollars, as a string. */
  monthToDateNanoUsd: string
  turns: number
  /** The effective limit, or null when none applies. */
  limitCents: number | null
  /** This month's cost per agent or model, highest first. */
  bySource: { name: string; costNanoUsd: string }[]
  /** ISO timestamp of the next UTC month start. */
  resetsAt: string
}

export type MemberUsageResponse = { usage: MemberUsage | null }
