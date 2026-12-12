/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ImageSupport } from './defaults/models'
import {
  isOrgCreatableProvider,
  type OrgConnectionTestFailure,
  type OrgCreatableProviderType,
  type OrgProviderType,
} from './org-connections'

/**
 * An org model as a member's app sees it. The app picks it as `org:<id>`; no upstream id, URL or
 * connection, only the type of provider the connection is, for its label and icon.
 */
export type MemberOrgModel = {
  id: string
  name: string
  provider: OrgCreatableProviderType
  vendor: string | null
  description: string | null
  /** The request format the backend speaks to the model's connection. */
  wire: 'openai' | 'anthropic'
  toolUsage: boolean
  isConfidential: boolean
  startWithReasoning: boolean
  reasoningEffort: string | null
  supportsParallelToolCalls: boolean
  contextWindow: number | null
  imageSupport: ImageSupport | null
}

/**
 * The request format each creatable provider's models speak. A connection whose provider has none
 * (search, agent and deployment-only providers) can't hold a model.
 */
export const orgModelWires = {
  openai: 'openai',
  openrouter: 'openai',
  fireworks: 'openai',
  custom: 'openai',
  anthropic: 'anthropic',
} as const satisfies Record<OrgCreatableProviderType, MemberOrgModel['wire']>

/** The wire of `provider`'s models, or null when it can't hold one. */
export const orgModelWireOf = (provider: OrgProviderType): MemberOrgModel['wire'] | null =>
  isOrgCreatableProvider(provider) ? orgModelWires[provider] : null

/** Who sees a model: every user, signed out included, or only org members. */
export type OrgModelVisibility = 'everyone' | 'members'

/** What a model costs, in USD per 1M tokens. `cacheRead` is null when the price has no cache read rate. */
export type OrgModelPrices = { input: number; output: number; cacheRead: number | null }

/**
 * The prices an admin sends, in USD per 1M tokens, each at least 0 (0 is free). An omitted `cacheRead` keeps
 * the stored one; null clears it.
 */
export type OrgModelPricesInput = { input: number; output: number; cacheRead?: number | null }

/** The most any one price may be, in USD per 1M tokens; keeps the stored nano-USD per token well inside a bigint. */
export const maxOrgModelPriceUsdPerMTok = 1_000_000

/** Stored nano-USD per token is USD per 1M tokens x 1000. */
const nanoPerUsdPerMTok = 1000

/** A price in USD per 1M tokens as the stored nano-USD per token. */
export const usdPerMTokToNano = (usdPerMTok: number): bigint => BigInt(Math.round(usdPerMTok * nanoPerUsdPerMTok))

/**
 * Whether a price in USD per 1M tokens stores without rounding, which needs at most three decimals. A finer one
 * would be billed as a different rate: 0.0004 stores as free, and 2.0004 as 2.
 */
export const isExactPrice = (usdPerMTok: number): boolean =>
  Math.round(usdPerMTok * nanoPerUsdPerMTok) / nanoPerUsdPerMTok === usdPerMTok

/** A stored nano-USD per token price as USD per 1M tokens. */
export const nanoToUsdPerMTok = (nano: bigint): number => Number(nano) / nanoPerUsdPerMTok

/** A price row of a provider type, for prefilling a model's prices. */
export type OrgModelPriceRow = { model: string } & OrgModelPrices

export type OrgModelPricesResponse = { items: OrgModelPriceRow[] }

/**
 * An org model as the admin API shows it, with its connection's name and state. A model with no connection
 * (a built-in one whose key was never set) has null connection fields and reads as off. Timestamps are ISO
 * 8601 strings. `prices` is null when no price row exists for the model's provider type and upstream id.
 */
export type OrgModel = {
  id: string
  providerConnectionId: string | null
  connectionName: string | null
  provider: OrgProviderType | null
  connectionEnabled: boolean
  name: string
  model: string
  enabled: boolean
  toolUsage: boolean
  imageSupport: ImageSupport | null
  visibility: OrgModelVisibility
  prices: OrgModelPrices | null
  createdAt: string
  updatedAt: string
}

/**
 * Models to add on one connection. A model the connection already has live is skipped; a removed one is
 * restored as it was, so its `visibility` is used only for a new row. `prices` are written only for a model
 * that sends them.
 */
export type CreateOrgModelsBody = {
  providerConnectionId: string
  models: {
    model: string
    name: string
    toolUsage?: boolean
    imageSupport?: ImageSupport | null
    visibility?: OrgModelVisibility
    prices?: OrgModelPricesInput
  }[]
}

/** At least one field. */
export type UpdateOrgModelBody = {
  name?: string
  model?: string
  toolUsage?: boolean
  enabled?: boolean
  visibility?: OrgModelVisibility
  prices?: OrgModelPricesInput
}

/** A model a connection's provider lists. `supportsImages` is undefined when the provider doesn't say. */
export type OrgModelCatalogItem = { id: string; name?: string; supportsImages?: boolean }

export type OrgModelCatalogResult =
  | { ok: true; items: OrgModelCatalogItem[] }
  | { ok: false; reason: OrgConnectionTestFailure }

export type TestOrgModelBody = { providerConnectionId: string; model: string }

/** `toolSupport` is the member probe's verdict: whether the model took a request with a tool. */
export type OrgModelTestResult =
  | { ok: true; toolSupport: 'supported' | 'unsupported' }
  | { ok: false; reason: OrgConnectionTestFailure }
