/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { emptyPriceFields, parsePriceFields, priceChange, priceFieldsOf } from './org-model-pricing'

describe('org model pricing', () => {
  it('fills the fields from a stored price, blank for none', () => {
    expect(priceFieldsOf({ input: 2, output: 8, cacheRead: null })).toEqual({ input: '2', output: '8', cacheRead: '' })
    expect(priceFieldsOf(null)).toEqual(emptyPriceFields)
  })

  it('parses input and output, and a blank cache read as a clear; free is valid', () => {
    expect(parsePriceFields({ input: '0', output: '1.5', cacheRead: '' })).toEqual({
      input: 0,
      output: 1.5,
      cacheRead: null,
    })
    expect(parsePriceFields({ input: '1', output: '2', cacheRead: '0.1' })).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
    })
  })

  it('rejects blank, negative, non-numeric and too-large prices', () => {
    expect(parsePriceFields({ input: '', output: '1', cacheRead: '' })).toBeNull()
    expect(parsePriceFields({ input: '-1', output: '1', cacheRead: '' })).toBeNull()
    expect(parsePriceFields({ input: 'x', output: '1', cacheRead: '' })).toBeNull()
    expect(parsePriceFields({ input: '1', output: '2', cacheRead: '2000000' })).toBeNull()
  })

  it('sends nothing for fields equal to the stored ones, and needs a price when none is stored', () => {
    const stored = priceFieldsOf({ input: 2, output: 8, cacheRead: null })
    expect(priceChange(stored, stored)).toEqual({ prices: undefined, isInvalid: false })
    expect(priceChange({ ...stored, output: '9' }, stored)).toEqual({
      prices: { input: 2, output: 9, cacheRead: null },
      isInvalid: false,
    })
    // Clearing a stored cache read sends an explicit null.
    const withCache = priceFieldsOf({ input: 2, output: 8, cacheRead: 0.5 })
    expect(priceChange({ ...withCache, cacheRead: '' }, withCache)).toEqual({
      prices: { input: 2, output: 8, cacheRead: null },
      isInvalid: false,
    })
    expect(priceChange(emptyPriceFields, null)).toEqual({ prices: undefined, isInvalid: true })
    expect(priceChange({ ...stored, input: '' }, stored).isInvalid).toBe(true)
  })
})
