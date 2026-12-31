/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db, QueryableDatabase } from '@/db/client'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { maxPostgresInteger } from '@/db/limits'
import { localGroup, orgMemberQuota, orgMembership, orgUsageLimit, orgUsageQuota, scimGroup } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { loadMemberGroups, type MemberGroups } from '@/org/access'
import type { MemberUsageLimit, UsageQuotaSettings } from '@shared/admin-api'
import type { OrgModelProviderType } from '@shared/org-connections'
import { centsToNanoUsd, effectiveMonthlyLimitCents, type UsageWindow } from '@shared/usage-limits'
import { APIError } from 'better-auth'
import { and, eq, gte, inArray, ne, or, sql, type SQL } from 'drizzle-orm'
import type { AgentUsage } from './acp-usage'

/** The providers a metered call can run on: every connection type that holds a model. */
export type InferenceProviderType = OrgModelProviderType
/** Ledger provider of an org agent's rows. Kept out of `InferenceProviderType`: an agent holds no model connection. */
export const agentUsageProvider = 'agent'
export type ManagedInferenceIdentity = Readonly<{ provider: InferenceProviderType; model: string }>
/** What a price and a ledger row key on: a managed model, or an org agent. Admission takes only the narrow type. */
export type LedgerIdentity = Readonly<{ provider: InferenceProviderType | typeof agentUsageProvider; model: string }>
export type InferenceTokenCounts = Readonly<{
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheCreationTokens?: number
  cacheCreation1hTokens?: number
  cacheReadTokens?: number
}>
type PriceRates = Readonly<{
  inputNanoUsdPerToken: bigint
  outputNanoUsdPerToken: bigint
  /** The provider's cached-input rate; absent means cache reads bill at the input rate (Anthropic: a tenth of it). */
  cacheReadNanoUsdPerToken?: bigint
}>
export type InferencePrice = ManagedInferenceIdentity & PriceRates
/** A price the ledger can bill: a managed model's, or an org agent's. */
export type LedgerPrice = LedgerIdentity & PriceRates
/** The rolling windows' limits, and the member's monthly usage limit when one applies. */
export type InferenceQuotaLimits = Readonly<{
  fiveHourCents: number | null
  sevenDayCents: number | null
  monthlyCents?: number | null
}>
export type InferenceQuotaDecision =
  | Readonly<{
      allowed: true
      exceededWindow: null
      fiveHourSpentNanoUsd: bigint
      sevenDaySpentNanoUsd: bigint
      limits: InferenceQuotaLimits
    }>
  | Readonly<{
      allowed: false
      exceededWindow: UsageWindow
      fiveHourSpentNanoUsd: bigint
      sevenDaySpentNanoUsd: bigint
      limits: InferenceQuotaLimits
    }>
export type ManagedInferenceAdmission =
  | Readonly<{ outcome: 'allowed'; price: InferencePrice }>
  | Readonly<{ outcome: 'price-unavailable' }>
  | Readonly<{ outcome: 'quota-exceeded'; decision: Extract<InferenceQuotaDecision, { allowed: false }> }>
  /** Below the limit, but the request does not fit beside the user's requests still running. */
  | Readonly<{ outcome: 'request-in-progress' }>
export type InferenceDatabase = Pick<typeof db, 'insert' | 'select'>
/**
 * What admission and a hold's end need: admission opens a transaction and reads the member's limit, release deletes
 * a hold, retain updates it.
 */
export type InferenceLedgerDatabase = InferenceDatabase &
  Pick<typeof db, 'delete' | 'execute' | 'transaction' | 'update'>
/** The hold admission records for a request: a ledger row written before the provider is called. */
export type InferenceHold = Readonly<{
  /** The request's usage event ID. The request's usage settles the hold under this ID. */
  id: string
  /** The most the request can cost at `price`. Its hold charges this, capped at what is left of the limit. */
  maxCostNanoUsd: (price: InferencePrice) => bigint
}>
export type RecordInferenceUsageInput = Readonly<{
  id: string
  userId: string
  counts: InferenceTokenCounts
  price: LedgerPrice
}>

const postgresBigintMax = 9_223_372_036_854_775_807n

export class InferenceTokenCountOutOfRangeError extends Error {}
export class InferenceCostOverflowError extends Error {}

/**
 * The per-token rates for a provider and model, or null when no price row exists. The cache-read rate is left out
 * when the row has none, so cache reads bill as `cacheReadCost` decides.
 */
const loadPriceRates = async (database: InferenceDatabase, identity: LedgerIdentity): Promise<PriceRates | null> => {
  const [price] = await database
    .select({
      inputNanoUsdPerToken: inferencePrices.inputNanoUsdPerToken,
      outputNanoUsdPerToken: inferencePrices.outputNanoUsdPerToken,
      cacheReadNanoUsdPerToken: inferencePrices.cacheReadNanoUsdPerToken,
    })
    .from(inferencePrices)
    .where(and(eq(inferencePrices.provider, identity.provider), eq(inferencePrices.model, identity.model)))
    .limit(1)
  if (!price) {
    return null
  }

  const { cacheReadNanoUsdPerToken, ...rates } = price
  return cacheReadNanoUsdPerToken === null ? rates : { ...rates, cacheReadNanoUsdPerToken }
}

/** Load the exact current price for a canonical provider and model. */
export const loadInferencePrice = async (
  database: InferenceDatabase,
  identity: ManagedInferenceIdentity,
): Promise<InferencePrice | null> => {
  const rates = await loadPriceRates(database, identity)
  return rates && { ...identity, ...rates }
}

/**
 * Cost of the cache-read tokens: the row's cached-input rate when it has one, otherwise Anthropic's tenth of
 * the input rate. Any other provider without a rate bills them as ordinary input, as before the column existed.
 */
const cacheReadCost = (cacheReadTokens: number, price: LedgerPrice): bigint => {
  if (price.cacheReadNanoUsdPerToken !== undefined) {
    return BigInt(cacheReadTokens) * price.cacheReadNanoUsdPerToken
  }
  if (price.provider === 'anthropic') {
    return (BigInt(cacheReadTokens) * price.inputNanoUsdPerToken) / 10n
  }
  return BigInt(cacheReadTokens) * price.inputNanoUsdPerToken
}

/** Calculate usage cost, applying Anthropic's cache write multipliers and each row's cache-read rate. */
export const calculateInferenceCost = (counts: InferenceTokenCounts, price: LedgerPrice): bigint => {
  const cacheCreationTokens = price.provider === 'anthropic' ? (counts.cacheCreationTokens ?? 0) : 0
  const cacheCreation1hTokens = price.provider === 'anthropic' ? (counts.cacheCreation1hTokens ?? 0) : 0
  const cacheReadTokens = counts.cacheReadTokens ?? 0
  const uncachedPromptTokens = counts.promptTokens - cacheCreationTokens - cacheReadTokens
  const cacheCreation5mTokens = cacheCreationTokens - cacheCreation1hTokens
  if (uncachedPromptTokens < 0 || cacheCreation5mTokens < 0) {
    throw new InferenceTokenCountOutOfRangeError()
  }
  const cost =
    BigInt(uncachedPromptTokens) * price.inputNanoUsdPerToken +
    (BigInt(cacheCreation5mTokens) * price.inputNanoUsdPerToken * 5n) / 4n +
    BigInt(cacheCreation1hTokens) * price.inputNanoUsdPerToken * 2n +
    cacheReadCost(cacheReadTokens, price) +
    BigInt(counts.completionTokens) * price.outputNanoUsdPerToken
  if (cost > postgresBigintMax) {
    throw new InferenceCostOverflowError()
  }
  return cost
}

/**
 * The most a request can cost: every prompt token billed at the highest input rate the provider bills (for
 * Anthropic, the one-hour cache write at twice the input price) and every allowed output token.
 */
export const calculateMaxInferenceCost = (
  price: InferencePrice,
  promptTokens: number,
  completionTokens: number,
): bigint =>
  calculateInferenceCost(
    {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cacheCreationTokens: promptTokens,
      cacheCreation1hTokens: promptTokens,
    },
    price,
  )

/**
 * Record a request's usage, settling its hold. The first record wins: recording an event that is already settled is
 * a replay, so a retry or a second report cannot change the charge.
 */
export const recordInferenceUsage = async (
  database: InferenceDatabase,
  input: RecordInferenceUsageInput,
): Promise<'inserted' | 'duplicate'> => {
  if (Object.values(input.counts).some((count) => count > maxPostgresInteger)) {
    throw new InferenceTokenCountOutOfRangeError()
  }

  const usage = {
    provider: input.price.provider,
    model: input.price.model,
    promptTokens: input.counts.promptTokens,
    completionTokens: input.counts.completionTokens,
    totalTokens: input.counts.totalTokens,
    costNanoUsd: calculateInferenceCost(input.counts, input.price),
    settled: true,
  }
  const rows = await database
    .insert(inferenceUsage)
    .values({ id: input.id, userId: input.userId, ...usage })
    .onConflictDoUpdate({ target: inferenceUsage.id, set: usage, setWhere: eq(inferenceUsage.settled, false) })
    .returning()

  return rows.length === 1 ? 'inserted' : 'duplicate'
}

/**
 * Record one turn of an org agent as a settled row. The agent's price comes from `inference_prices`; an agent
 * without one costs nothing, and its row is still written. Agent cache writes bill as ordinary input.
 */
export const recordAgentUsage = async (
  database: InferenceDatabase,
  userId: string,
  agentId: string,
  usage: AgentUsage,
): Promise<'inserted' | 'duplicate'> => {
  const identity = { provider: agentUsageProvider, model: agentId } as const
  const rates = (await loadPriceRates(database, identity)) ?? { inputNanoUsdPerToken: 0n, outputNanoUsdPerToken: 0n }
  const price: LedgerPrice = { ...identity, ...rates }
  return recordInferenceUsage(database, {
    id: crypto.randomUUID(),
    userId,
    price,
    counts: {
      promptTokens: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
      cacheReadTokens: usage.cacheReadTokens,
      completionTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    },
  })
}

/**
 * Delete the hold of a request that never reached the provider or that the provider refused, so it costs nothing. A
 * settled row is never touched.
 */
export const releaseInferenceHold = (database: InferenceLedgerDatabase, id: string): Promise<void> =>
  releaseInferenceHolds(database, [id])

/** Release several holds at once, as {@link releaseInferenceHold} releases one. */
export const releaseInferenceHolds = async (
  database: InferenceLedgerDatabase,
  ids: readonly string[],
): Promise<void> => {
  await database
    .delete(inferenceUsage)
    .where(and(inArray(inferenceUsage.id, [...ids]), eq(inferenceUsage.settled, false)))
}

/**
 * Keep the hold of a request that ended without usage as its charge. The row is marked settled at the cost it held,
 * so it no longer counts as a request still running. A settled row is never touched.
 */
export const retainInferenceHold = async (database: InferenceLedgerDatabase, id: string): Promise<void> => {
  await database
    .update(inferenceUsage)
    .set({ settled: true })
    .where(and(eq(inferenceUsage.id, id), eq(inferenceUsage.settled, false)))
}

/** The start of the current UTC calendar month on the database clock. */
export const monthStartSql = () => sql`date_trunc('month', statement_timestamp() at time zone 'utc') at time zone 'utc'`

/** Select the rolling limits for the caller's account type. */
export const getInferenceQuotaLimits = (settings: UsageQuotaSettings, isAnonymous: boolean) =>
  isAnonymous
    ? { fiveHourCents: settings.anonymousFiveHourCents, sevenDayCents: settings.anonymousSevenDayCents }
    : { fiveHourCents: settings.registeredFiveHourCents, sevenDayCents: settings.registeredSevenDayCents }

/** Read limits and spend in one query. Starting from the org row gives first-time users zero spend. */
export const readInferenceSpend = async (
  database: InferenceDatabase,
  userId: string,
  isAnonymous: boolean,
  holds: 'include' | 'exclude-live' = 'include',
) => {
  const { createdAt, costNanoUsd, provider, settled } = inferenceUsage
  const managed = ne(provider, agentUsageProvider)
  // The transaction may have waited for the admission lock across a window boundary.
  const recent = gte(createdAt, sql`statement_timestamp() - interval '5 hours'`)
  const weekStart = sql`statement_timestamp() - interval '168 hours'`
  const week = sql`${managed} and ${createdAt} >= ${weekStart}`
  const month = gte(createdAt, monthStartSql())
  const afterReset = (column: 'fiveHourFrom' | 'sevenDayFrom' | 'monthFrom') =>
    isAnonymous
      ? undefined
      : sql`${createdAt} > greatest(coalesce(${orgUsageQuota[column]}, '-infinity'::timestamptz),
          coalesce(${orgMemberQuota[column]}, '-infinity'::timestamptz))`
  const fiveHour = and(managed, recent, afterReset('fiveHourFrom'))
  const sevenDay = and(week, afterReset('sevenDayFrom'))
  const countedMonth = and(month, afterReset('monthFrom'))
  // Uncapped holds can add up to more than a bigint. Read the numeric sum as text to keep every digit.
  const spent = (filter: SQL | undefined) =>
    sql`coalesce(sum(${costNanoUsd}) filter (where ${filter}), 0)::text`.mapWith(BigInt)
  const running = sql`${managed} and not ${settled} and ${recent}`
  const liveHold = (filter: SQL | undefined) => sql<boolean>`count(*) filter (where ${filter} and ${running}) > 0`
  const [row] = await database
    .select({
      settings: {
        anonymousFiveHourCents: orgUsageQuota.anonymousFiveHourCents,
        anonymousSevenDayCents: orgUsageQuota.anonymousSevenDayCents,
        registeredFiveHourCents: orgUsageQuota.registeredFiveHourCents,
        registeredSevenDayCents: orgUsageQuota.registeredSevenDayCents,
      },
      fiveHourSpentNanoUsd: spent(fiveHour),
      sevenDaySpentNanoUsd: spent(sevenDay),
      monthSpentNanoUsd: spent(countedMonth),
      monthToDateNanoUsd: spent(month),
      hasRollingSpend: sql<boolean>`count(*) filter (where ${week} and ${costNanoUsd} > 0) > 0`,
      fiveHourLiveHold: liveHold(fiveHour),
      sevenDayLiveHold: liveHold(sevenDay),
      monthLiveHold: liveHold(countedMonth),
    })
    .from(orgUsageQuota)
    .leftJoin(orgMembership, and(eq(orgMembership.orgId, orgUsageQuota.orgId), eq(orgMembership.userId, userId)))
    .leftJoin(orgMemberQuota, eq(orgMemberQuota.membershipId, orgMembership.id))
    .leftJoin(
      inferenceUsage,
      and(
        eq(inferenceUsage.userId, userId),
        gte(createdAt, sql`least(${weekStart}, ${monthStartSql()})`),
        holds === 'exclude-live' ? sql`not (${running})` : undefined,
      ),
    )
    .where(eq(orgUsageQuota.orgId, getCurrentOrganizationId()))
    .groupBy(orgUsageQuota.orgId, orgMemberQuota.membershipId)
  if (!row) {
    throw new APIError('SERVICE_UNAVAILABLE', { code: 'USAGE_QUOTA_UNAVAILABLE' })
  }
  const { settings, ...spend } = row
  return { ...spend, limits: getInferenceQuotaLimits(settings, isAnonymous) }
}

type InferenceSpend = Awaited<ReturnType<typeof readInferenceSpend>>

/** What is left of `limitCents` after `spent`; negative once spend passed it. */
const leftOf = (limitCents: number, spent: bigint) => centsToNanoUsd(limitCents) - spent

/** Check enabled windows in order of priority. A reset can clear a hold in one window and leave it in another. */
const quotaWindows = (spend: InferenceSpend, monthlyCents: number | null) => {
  const { fiveHourCents, sevenDayCents } = spend.limits
  const windows: { window: UsageWindow; left: bigint; liveHold: boolean }[] = []
  if (monthlyCents !== null) {
    windows.push({
      window: 'month',
      left: leftOf(monthlyCents, spend.monthSpentNanoUsd),
      liveHold: spend.monthLiveHold,
    })
  }
  if (fiveHourCents !== null) {
    windows.push({
      window: '5h',
      left: leftOf(fiveHourCents, spend.fiveHourSpentNanoUsd),
      liveHold: spend.fiveHourLiveHold,
    })
  }
  if (sevenDayCents !== null) {
    windows.push({
      window: '7d',
      left: leftOf(sevenDayCents, spend.sevenDaySpentNanoUsd),
      liveHold: spend.sevenDayLiveHold,
    })
  }
  return windows
}

/** The first limit a member has reached, independent of the next request's price. */
export const decideQuota = (
  spend: InferenceSpend,
  monthlyCents: number | null,
  windows = quotaWindows(spend, monthlyCents),
): InferenceQuotaDecision => {
  const { fiveHourSpentNanoUsd, sevenDaySpentNanoUsd } = spend
  const amounts = { fiveHourSpentNanoUsd, sevenDaySpentNanoUsd, limits: { ...spend.limits, monthlyCents } }
  const exceeded = windows.find(({ left }) => left <= 0n)
  return exceeded
    ? { allowed: false, exceededWindow: exceeded.window, ...amounts }
    : { allowed: true, exceededWindow: null, ...amounts }
}

/** Serialize admission, usage requests and member resets until the transaction commits. */
export const lockInferenceQuota = async (tx: QueryableDatabase, userId: string) => {
  // A hash collision only makes two users wait on each other.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inference-quota:${userId}`})::bigint)`)
}

/**
 * Admit a request against the user's rolling quota and monthly usage limit, and record its hold in the same
 * transaction. `monthlyLimitCents` reads the member's limit (see {@link memberMonthlyLimitCents}) once the model
 * has a price. A per-user advisory lock serializes admissions across every backend process, so each admission sees
 * the holds of the requests still running.
 *
 * Each window with a live hold must cover the full cost of the next request. Other windows need only
 * a positive balance. Reserve the request maximum, capped by the smallest remaining balance if limits apply.
 *
 * A hold is charged until usage settles it. A request that ends without usage keeps its hold as its charge
 * ({@link retainInferenceHold}). The retained hold then counts as spent quota, not as a request still running. A
 * hold stays unsettled when its process dies first, so only holds from the last 5 hours count as requests still
 * running. Older holds still count toward spend in longer windows.
 */
export const checkManagedInferenceAdmission = async (
  database: InferenceLedgerDatabase,
  identity: ManagedInferenceIdentity,
  userId: string,
  isAnonymous: boolean,
  hold: InferenceHold,
  monthlyLimitCents: () => Promise<number | null>,
): Promise<ManagedInferenceAdmission> => {
  const price = await loadInferencePrice(database, identity)
  if (!price) {
    return { outcome: 'price-unavailable' }
  }
  const requestMaxNanoUsd = hold.maxCostNanoUsd(price)
  const monthlyCents = await monthlyLimitCents()

  return database.transaction(async (tx) => {
    await lockInferenceQuota(tx, userId)
    const spend = await readInferenceSpend(tx, userId, isAnonymous)
    const windows = quotaWindows(spend, monthlyCents)
    if (windows.some(({ liveHold, left }) => liveHold && requestMaxNanoUsd > left)) {
      return { outcome: 'request-in-progress' }
    }
    const decision = decideQuota(spend, monthlyCents, windows)
    if (!decision.allowed) {
      return { outcome: 'quota-exceeded', decision }
    }
    await tx.insert(inferenceUsage).values({
      id: hold.id,
      userId,
      provider: price.provider,
      model: price.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costNanoUsd: windows.reduce((min, { left }) => (left < min ? left : min), requestMaxNanoUsd),
      // The transaction's now() can predate a reset that completed while we waited for the lock.
      createdAt: sql`statement_timestamp()`,
      settled: false,
    })
    return { outcome: 'allowed', price }
  })
}

/** What a limit lookup needs: the auth adapter, read only when the org has limits, and the database. */
export type UsageLimitDeps = { auth: Pick<Auth, '$context'>; database: QueryableDatabase }

/**
 * The limits that reach a member with access: their own, and the highest among their groups', local and SCIM, with
 * that group's name. Both null when neither is set.
 */
export const loadMemberUsageLimit = async (
  database: QueryableDatabase,
  groups: MemberGroups,
): Promise<MemberUsageLimit> => {
  const rows = await database
    .select({
      membershipId: orgUsageLimit.membershipId,
      groupId: sql<string | null>`coalesce(${orgUsageLimit.localGroupId}, ${orgUsageLimit.scimGroupId})`,
      name: sql<string | null>`coalesce(${localGroup.name}, ${scimGroup.displayName})`,
      cents: orgUsageLimit.monthlyLimitCents,
    })
    .from(orgUsageLimit)
    .leftJoin(localGroup, eq(localGroup.id, orgUsageLimit.localGroupId))
    .leftJoin(scimGroup, eq(scimGroup.id, orgUsageLimit.scimGroupId))
    .where(
      and(
        eq(orgUsageLimit.orgId, getCurrentOrganizationId()),
        or(
          eq(orgUsageLimit.membershipId, groups.membershipId),
          ...(groups.localGroupIds.length > 0 ? [inArray(orgUsageLimit.localGroupId, groups.localGroupIds)] : []),
          ...groups.scimGroups.map((group) =>
            and(
              eq(orgUsageLimit.identityConnectionId, group.identityConnectionId),
              eq(orgUsageLimit.scimGroupId, group.scimGroupId),
            ),
          ),
        ),
      ),
    )
  const memberCents = rows.find((row) => row.membershipId !== null)?.cents ?? null
  const highest = rows
    .filter((row) => row.membershipId === null)
    .reduce<(typeof rows)[number] | null>((top, row) => (top === null || row.cents > top.cents ? row : top), null)
  return {
    memberCents,
    group: highest && { groupId: highest.groupId ?? '', name: highest.name ?? '', cents: highest.cents },
  }
}

/** The limit that applies: the member's own, else their highest group's. */
export const effectiveLimitCents = ({ memberCents, group }: MemberUsageLimit) =>
  effectiveMonthlyLimitCents(memberCents, group ? [group.cents] : [])

/**
 * The member's monthly limit in cents, or null when none applies: the org set no limit at all, the user is not a
 * member with access, or neither they nor their groups have one. An org without limits never reads the adapter.
 */
export const memberMonthlyLimitCents = async ({ auth, database }: UsageLimitDeps, userId: string) => {
  const [anyLimit] = await database
    .select({ id: orgUsageLimit.id })
    .from(orgUsageLimit)
    .where(eq(orgUsageLimit.orgId, getCurrentOrganizationId()))
    .limit(1)
  if (!anyLimit) {
    return null
  }
  const { adapter } = await auth.$context
  const groups = await loadMemberGroups({ adapter, database }, userId)
  return groups && effectiveLimitCents(await loadMemberUsageLimit(database, groups))
}

/**
 * Whether the member's spend this UTC month, every provider and holds included, has reached their limit. The agent
 * sockets refuse a new prompt then; a turn already running finishes.
 */
export const usageLimitReached = async (deps: UsageLimitDeps, userId: string): Promise<boolean> => {
  const limitCents = await memberMonthlyLimitCents(deps, userId)
  if (limitCents === null) {
    return false
  }
  const { monthSpentNanoUsd } = await readInferenceSpend(deps.database, userId, false)
  return leftOf(limitCents, monthSpentNanoUsd) <= 0n
}
