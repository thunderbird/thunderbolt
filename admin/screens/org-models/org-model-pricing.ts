/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { OrgAgentPrices } from '@shared/org-agents'
import {
  isExactPrice,
  maxOrgModelPriceUsdPerMTok,
  type OrgModelPricesInput,
  type OrgModelVisibility,
} from '@shared/org-models'

/** What a new model is visible to unless the admin picks otherwise; the backend's own default. */
export const defaultOrgModelVisibility: OrgModelVisibility = 'members'

/** The three price inputs as typed, in USD per 1M tokens. A blank string is an empty input. */
export type PriceFields = { input: string; output: string; cacheRead: string }

export const emptyPriceFields: PriceFields = { input: '', output: '', cacheRead: '' }

/** The inputs a stored price fills; none when the model or agent has no price row. */
export const priceFieldsOf = (prices: OrgModelPricesInput | null): PriceFields =>
  prices
    ? { input: String(prices.input), output: String(prices.output), cacheRead: prices.cacheRead?.toString() ?? '' }
    : emptyPriceFields

/**
 * A decimal with an optional exponent, such as `1.5`, `.5` or `1e-3`: no sign, comma or hex, and no half-typed
 * exponent, which `Number()` would read as another rate or reject. The integer digits can match only one
 * way, so a long malformed entry fails fast.
 */
const plainDecimal = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i

/** Decimal places the ledger keeps for a price: whole nano-USD per token is three of USD per 1M tokens. */
const storedDecimals = 3

/**
 * How many decimal places a price needs, read off its digits and exponent as typed: `2.0000` needs none and
 * `1e-3` three, while `1e-324` needs 324 though `Number` would call it 0.
 */
const decimalPlaces = (whole: string, fraction: string, exponent: string) => {
  const digits = `${whole}${fraction}`.replace(/^0+/, '')
  if (digits === '') {
    return 0
  }
  // A backward scan, not /0+$/, which restarts at every zero of an inner run and turns a pasted value quadratic.
  const trailingZeros = digits.length - 1 - [...digits].findLastIndex((digit) => digit !== '0')
  return Math.max(0, fraction.length - Number(exponent) - trailingZeros)
}

/**
 * A well-formed, in-range typed price as a number, and whether the ledger stores it exactly. Precision is
 * judged on the text, then again on the number, so a value too fine for a double never passes as a rounded one.
 */
const readPrice = (value: string) => {
  const text = value.trim()
  const match = plainDecimal.exec(text)
  const price = Number(text)
  if (!match || !Number.isFinite(price) || price > maxOrgModelPriceUsdPerMTok) {
    return null
  }
  const [, whole = '', fraction = '', fractionOnly = '', exponent = '0'] = match
  const exact = decimalPlaces(whole, fraction || fractionOnly, exponent) <= storedDecimals && isExactPrice(price)
  return { price, exact }
}

const parsePrice = (value: string): number | null => {
  const read = readPrice(value)
  return read?.exact ? read.price : null
}

/**
 * Whether a typed price is a well-formed, in-range number with more decimals than the ledger keeps, so the
 * form can say so instead of its generic complaint.
 */
export const hasTooManyDecimals = (fields: PriceFields) =>
  [fields.input, fields.output, fields.cacheRead].some((value) => readPrice(value)?.exact === false)

/**
 * The prices to send for typed fields, or null when input or output is blank, malformed, out of range or
 * finer than the ledger stores, or a cache read is typed but any of those. A blank cache read is sent as
 * null, which clears a stored one.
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
 * Whether two sets of typed prices mean the same rates: `2` and `2.00` do. Fields that don't both parse
 * are compared as typed, so an incomplete entry never equals a complete one.
 */
export const samePrices = (a: PriceFields, b: PriceFields) => {
  const parsedA = parsePriceFields(a)
  const parsedB = parsePriceFields(b)
  if (!parsedA || !parsedB) {
    return samePriceFields(a, b)
  }
  return parsedA.input === parsedB.input && parsedA.output === parsedB.output && parsedA.cacheRead === parsedB.cacheRead
}

/**
 * What a model's price fields mean for a save. `stored` is the price row the fields opened with, or
 * null when there is none. Prices are sent when there is no row, or when a rate changed, so a save
 * never reprices what the admin left alone. `isInvalid` is a price that must be sent but can't be.
 */
export const priceChange = (fields: PriceFields, stored: PriceFields | null) => {
  if (stored && samePrices(fields, stored)) {
    return { prices: undefined, isInvalid: false }
  }
  const prices = parsePriceFields(fields)
  return { prices: prices ?? undefined, isInvalid: prices === null }
}

/**
 * What an agent's or pipeline's price fields mean for a save: input and output only, as the API refuses
 * a cache price. `opened` is what the fields opened with, empty when there is no price. Nothing is sent
 * while the fields match it, so both empty is no price; once they differ both must be valid, which also
 * makes emptying a stored price invalid (typing 0 makes it free).
 */
export const agentPriceChange = (fields: PriceFields, opened: PriceFields) => {
  const { prices, isInvalid } = priceChange(fields, opened)
  return { prices: prices && ({ input: prices.input, output: prices.output } satisfies OrgAgentPrices), isInvalid }
}
