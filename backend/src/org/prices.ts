/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { inferencePrices, orgAgent } from '@/db/schema'
import { agentUsageProvider } from '@/inference/usage-ledger'
import type { OrgAgentPrices } from '@shared/org-agents'
import { nanoToUsdPerMTok, type OrgModelPricesInput, usdPerMTokToNano } from '@shared/org-models'
import { and, eq } from 'drizzle-orm'

/*
 * The `inference_prices` rows an admin edits: a model's, keyed by its provider type and upstream id, and an
 * agent's or Haystack pipeline's, keyed by `agent` and its `org_agent` id.
 */

export type PriceTarget = { provider: string; model: string }

export type OrgModelPriceView = { input: number; output: number; cacheRead: number | null }

/** A price change as the Audit Log shows it. */
export type PriceChange = { from: OrgModelPriceView | null; to: OrgModelPriceView | null }

/** The price row of an org agent or pipeline. */
export const agentPriceTarget = (agentId: string): PriceTarget => ({ provider: agentUsageProvider, model: agentId })

/** A stored price in USD per 1M tokens, or null when there is no row. */
export const toPriceView = (
  input: bigint | null,
  output: bigint | null,
  cacheRead: bigint | null,
): OrgModelPriceView | null =>
  input === null || output === null
    ? null
    : {
        input: nanoToUsdPerMTok(input),
        output: nanoToUsdPerMTok(output),
        cacheRead: cacheRead === null ? null : nanoToUsdPerMTok(cacheRead),
      }

/** The price row of a provider type and upstream model, or undefined. */
export const findPrice = async (tx: QueryableDatabase, { provider, model }: PriceTarget) => {
  const [row] = await tx
    .select()
    .from(inferencePrices)
    .where(and(eq(inferencePrices.provider, provider), eq(inferencePrices.model, model)))
  return row
}

/**
 * Write the price a model is sent, on its (provider type, upstream model) key, and answer with the audited
 * change, or null when it equals the stored one. An omitted `cacheRead` keeps the stored one; null clears it.
 */
export const writePrices = async (
  tx: QueryableDatabase,
  target: PriceTarget,
  prices: OrgModelPricesInput,
): Promise<PriceChange | null> => {
  const current = await findPrice(tx, target)
  const input = usdPerMTokToNano(prices.input)
  const output = usdPerMTokToNano(prices.output)
  const cacheRead = prices.cacheRead == null ? prices.cacheRead : usdPerMTokToNano(prices.cacheRead)
  const unchanged =
    current !== undefined &&
    current.inputNanoUsdPerToken === input &&
    current.outputNanoUsdPerToken === output &&
    (cacheRead === undefined || current.cacheReadNanoUsdPerToken === cacheRead)
  if (unchanged) {
    return null
  }
  await tx
    .insert(inferencePrices)
    .values({
      ...target,
      inputNanoUsdPerToken: input,
      outputNanoUsdPerToken: output,
      cacheReadNanoUsdPerToken: cacheRead ?? null,
    })
    .onConflictDoUpdate({
      target: [inferencePrices.provider, inferencePrices.model],
      set: {
        inputNanoUsdPerToken: input,
        outputNanoUsdPerToken: output,
        // Undefined is left out of the update, so an omitted cache read keeps the stored one.
        cacheReadNanoUsdPerToken: cacheRead,
        updatedAt: new Date(),
      },
    })
  const next = await findPrice(tx, target)
  return {
    from: current
      ? toPriceView(current.inputNanoUsdPerToken, current.outputNanoUsdPerToken, current.cacheReadNanoUsdPerToken)
      : null,
    to: next ? toPriceView(next.inputNanoUsdPerToken, next.outputNanoUsdPerToken, next.cacheReadNanoUsdPerToken) : null,
  }
}

/**
 * The admin reads join an agent to its price row in one statement, so the price and the agent's fields always
 * come from one committed state. Left-join `inferencePrices` on this and select these columns.
 */
export const agentPriceJoin = () =>
  and(eq(inferencePrices.provider, agentUsageProvider), eq(inferencePrices.model, orgAgent.id))

export const agentPriceColumns = {
  priceInput: inferencePrices.inputNanoUsdPerToken,
  priceOutput: inferencePrices.outputNanoUsdPerToken,
}

/** The joined price columns of an agent as USD per 1M tokens, or null when the agent has no price row. */
export const toAgentPrices = (input: bigint | null, output: bigint | null): OrgAgentPrices | null =>
  input === null || output === null ? null : { input: nanoToUsdPerMTok(input), output: nanoToUsdPerMTok(output) }
