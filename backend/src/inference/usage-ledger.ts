/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { Settings } from '@/config/settings'
import type { db, QueryableDatabase } from '@/db/client'
import { inferencePrices, inferenceUsage } from '@/db/inference-usage-schema'
import { maxPostgresInteger } from '@/db/limits'
import { localGroup, orgUsageLimit, scimGroup } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { loadMemberGroups, type MemberGroups } from '@/org/access'
import type { MemberUsageLimit } from '@shared/admin-api'
import type { OrgModelProviderType } from '@shared/org-connections'
import { centsToNanoUsd, effectiveMonthlyLimitCents } from '@shared/usage-limits'
import { and, eq, gte, inArray, ne, or, sql } from 'drizzle-orm'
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
  fiveHourCents: number
  sevenDayCents: number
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
      exceededWindow: '5h' | '7d' | 'month'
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

type InferenceSpend = Readonly<{
  fiveHourSpentNanoUsd: bigint
  sevenDaySpentNanoUsd: bigint
  monthSpentNanoUsd: bigint
  heldRequests: number
}>

/** The start of the current UTC calendar month on the database clock. */
export const monthStartSql = () => sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`

/**
 * Read both rolling windows' managed spend, the UTC month's spend of every provider (org agents too), holds
 * included, and the number of unsettled holds from the last 5 hours, whose requests may still be running. One
 * database-clock aggregate query reads them all.
 */
export const readInferenceSpend = async (database: InferenceDatabase, userId: string): Promise<InferenceSpend> => {
  const managed = ne(inferenceUsage.provider, agentUsageProvider)
  const [spend] = await database
    .select({
      fiveHourSpentNanoUsd:
        sql`coalesce(sum(${inferenceUsage.costNanoUsd}) filter (where ${managed} and ${inferenceUsage.createdAt} >= now() - interval '5 hours'), 0)::bigint`.mapWith(
          inferenceUsage.costNanoUsd,
        ),
      sevenDaySpentNanoUsd:
        sql`coalesce(sum(${inferenceUsage.costNanoUsd}) filter (where ${managed} and ${inferenceUsage.createdAt} >= now() - interval '7 days'), 0)::bigint`.mapWith(
          inferenceUsage.costNanoUsd,
        ),
      monthSpentNanoUsd:
        sql`coalesce(sum(${inferenceUsage.costNanoUsd}) filter (where ${inferenceUsage.createdAt} >= ${monthStartSql()}), 0)::bigint`.mapWith(
          inferenceUsage.costNanoUsd,
        ),
      heldRequests:
        sql`count(*) filter (where ${managed} and not ${inferenceUsage.settled} and ${inferenceUsage.createdAt} >= now() - interval '5 hours')`.mapWith(
          Number,
        ),
    })
    .from(inferenceUsage)
    .where(
      and(
        eq(inferenceUsage.userId, userId),
        gte(inferenceUsage.createdAt, sql`least(now() - interval '7 days', ${monthStartSql()})`),
      ),
    )
  return spend
}

/**
 * Whether the rolling windows are worth showing: they count managed models only, so a member who used none in the
 * last 7 days, or only org agents, would see them sit at zero. The 7 days include the 5 hours, and every limit is
 * positive, so a member a rolling limit refuses always has spend here.
 */
export const hasRollingSpend = (spend: InferenceSpend) => spend.sevenDaySpentNanoUsd > 0n

/** What is left of `limitCents` after `spent`; negative once spend passed it. */
const leftOf = (limitCents: number, spent: bigint) => centsToNanoUsd(limitCents) - spent

/** Decide a request alone: it is admitted while every window is below its limit. */
const decideQuota = (
  { fiveHourSpentNanoUsd, sevenDaySpentNanoUsd, monthSpentNanoUsd }: InferenceSpend,
  limits: InferenceQuotaLimits,
): InferenceQuotaDecision => {
  // The month first: it blocks the longest, so it is the one worth telling the member about.
  const monthExceeded = limits.monthlyCents != null && leftOf(limits.monthlyCents, monthSpentNanoUsd) <= 0n
  const fiveHourExceeded = leftOf(limits.fiveHourCents, fiveHourSpentNanoUsd) <= 0n
  const sevenDayExceeded = leftOf(limits.sevenDayCents, sevenDaySpentNanoUsd) <= 0n
  const exceededWindow = monthExceeded ? 'month' : fiveHourExceeded ? '5h' : sevenDayExceeded ? '7d' : null
  const spend = { fiveHourSpentNanoUsd, sevenDaySpentNanoUsd, limits }

  return exceededWindow
    ? { allowed: false, exceededWindow, ...spend }
    : { allowed: true, exceededWindow: null, ...spend }
}

/** Read every spend window, holds included, with one database-clock aggregate query. */
export const checkInferenceQuota = async (
  database: InferenceDatabase,
  userId: string,
  limits: InferenceQuotaLimits,
): Promise<InferenceQuotaDecision> => decideQuota(await readInferenceSpend(database, userId), limits)

/**
 * Admit a request against the user's rolling quota and monthly usage limit, and record its hold in the same
 * transaction. `monthlyLimitCents` reads the member's limit (see {@link memberMonthlyLimitCents}) once the model
 * has a price. A per-user advisory lock serializes admissions across every backend process, so each admission sees
 * the holds of the requests still running. Admission never lets settled spend plus holds pass a limit:
 *
 * - Beside requests still running, a request is admitted only if its whole maximum cost fits in what is left.
 *   Otherwise it is refused as `request-in-progress`, because it is admitted alone once those requests end, unless
 *   their usage reaches the limit.
 * - Alone, a request is admitted while both windows are below their limits, and its hold is at most what is left.
 *   Its usage can still take spend past the limit by up to its own cost.
 *
 * A hold is charged until usage settles it. A request that ends without usage keeps its hold as its charge
 * ({@link retainInferenceHold}). The retained hold then counts as spent quota, not as a request still running. A
 * hold stays unsettled when its process dies first, so only holds from the last 5 hours count as requests still
 * running. An older hold stops crowding out new requests, though the 7-day window still charges it.
 */
export const checkManagedInferenceAdmission = async (
  database: InferenceLedgerDatabase,
  identity: ManagedInferenceIdentity,
  userId: string,
  limits: InferenceQuotaLimits,
  hold: InferenceHold,
  monthlyLimitCents: () => Promise<number | null>,
): Promise<ManagedInferenceAdmission> => {
  const price = await loadInferencePrice(database, identity)
  if (!price) {
    return { outcome: 'price-unavailable' }
  }
  const requestMaxNanoUsd = hold.maxCostNanoUsd(price)
  const windows = { ...limits, monthlyCents: await monthlyLimitCents() }

  return database.transaction(async (tx) => {
    // `hashtext` is 32 bits, so two users can share a lock; they then only wait on each other's admissions.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`inference-quota:${userId}`})::bigint)`)
    const spend = await readInferenceSpend(tx, userId)
    const leftNanoUsd = [
      leftOf(windows.fiveHourCents, spend.fiveHourSpentNanoUsd),
      leftOf(windows.sevenDayCents, spend.sevenDaySpentNanoUsd),
      ...(windows.monthlyCents == null ? [] : [leftOf(windows.monthlyCents, spend.monthSpentNanoUsd)]),
    ].reduce((least, left) => (left < least ? left : least))
    // This runs before the limit check. A lone hold capped at what is left fills the limit, but only until its
    // request ends.
    if (spend.heldRequests > 0 && requestMaxNanoUsd > leftNanoUsd) {
      return { outcome: 'request-in-progress' }
    }
    const decision = decideQuota(spend, windows)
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
      costNanoUsd: requestMaxNanoUsd < leftNanoUsd ? requestMaxNanoUsd : leftNanoUsd,
      settled: false,
    })
    return { outcome: 'allowed', price }
  })
}

/** Select quota limits for an anonymous or registered user. */
export const getInferenceQuotaLimits = (
  settings: Pick<
    Settings,
    | 'inferenceQuotaAnonymousFiveHourCents'
    | 'inferenceQuotaAnonymousSevenDayCents'
    | 'inferenceQuotaRegisteredFiveHourCents'
    | 'inferenceQuotaRegisteredSevenDayCents'
  >,
  isAnonymous: boolean,
): InferenceQuotaLimits => {
  if (isAnonymous) {
    return {
      fiveHourCents: settings.inferenceQuotaAnonymousFiveHourCents,
      sevenDayCents: settings.inferenceQuotaAnonymousSevenDayCents,
    }
  }
  return {
    fiveHourCents: settings.inferenceQuotaRegisteredFiveHourCents,
    sevenDayCents: settings.inferenceQuotaRegisteredSevenDayCents,
  }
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
  const { monthSpentNanoUsd } = await readInferenceSpend(deps.database, userId)
  return leftOf(limitCents, monthSpentNanoUsd) <= 0n
}
