/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import {
  maxOrgModelPriceUsdPerMTok,
  type OrgModelPrices,
  type OrgModelPricesInput,
  type OrgModelVisibility,
} from '@shared/org-models'

/** What a new model is visible to unless the admin picks otherwise; the backend's own default. */
export const defaultOrgModelVisibility: OrgModelVisibility = 'members'

/** The three price inputs as typed, in USD per 1M tokens. A blank string is an empty input. */
export type PriceFields = { input: string; output: string; cacheRead: string }

export const emptyPriceFields: PriceFields = { input: '', output: '', cacheRead: '' }

/** The inputs a stored price fills; none when the model has no price row. */
export const priceFieldsOf = (prices: OrgModelPrices | null): PriceFields =>
  prices
    ? { input: String(prices.input), output: String(prices.output), cacheRead: prices.cacheRead?.toString() ?? '' }
    : emptyPriceFields

const parsePrice = (value: string): number | null => {
  if (!value.trim()) {
    return null
  }
  const price = Number(value)
  return Number.isFinite(price) && price >= 0 && price <= maxOrgModelPriceUsdPerMTok ? price : null
}

/**
 * The prices to send for typed fields, or null when input or output is blank or out of range, or a cache
 * read is typed but out of range. A blank cache read is sent as null, which clears a stored one.
 */
export const parsePriceFields = (fields: PriceFields): OrgModelPricesInput | null => {
  const input = parsePrice(fields.input)
  const output = parsePrice(fields.output)
  const cacheRead = fields.cacheRead.trim() ? parsePrice(fields.cacheRead) : undefined
  if (input === null || output === null || cacheRead === null) {
    return null
  }
  return { input, output, cacheRead: cacheRead ?? null }
}

/** Whether two sets of typed prices are the same, ignoring surrounding spaces. */
export const samePriceFields = (a: PriceFields, b: PriceFields) =>
  a.input.trim() === b.input.trim() && a.output.trim() === b.output.trim() && a.cacheRead.trim() === b.cacheRead.trim()

/**
 * What a model's price fields mean for a save. `stored` is the price row the fields opened with, or
 * null when there is none. Prices are sent when there is no row, or when a field changed, so a save
 * never reprices what the admin left alone. `isInvalid` is a price that must be sent but can't be.
 */
export const priceChange = (
  fields: PriceFields,
  stored: PriceFields | null,
): { prices: OrgModelPricesInput | undefined; isInvalid: boolean } => {
  if (stored && samePriceFields(fields, stored)) {
    return { prices: undefined, isInvalid: false }
  }
  const prices = parsePriceFields(fields)
  return { prices: prices ?? undefined, isInvalid: prices === null }
}
