/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import {
  agentPriceChange,
  emptyPriceFields,
  parsePriceFields,
  priceChange,
  priceFieldsOf,
  samePrices,
} from './org-model-pricing'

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

describe('typed prices', () => {
  const typed = (input: string, output = '1') => ({ input, output, cacheRead: '' })

  it('reads a well-formed number and refuses malformed or out-of-range text, so a typo is never another rate', () => {
    expect(parsePriceFields(typed('1.5'))?.input).toBe(1.5)
    expect(parsePriceFields(typed('.5'))?.input).toBe(0.5)
    expect(parsePriceFields(typed(' 3. '))?.input).toBe(3)
    expect(parsePriceFields(typed('1000000'))?.input).toBe(1_000_000)
    for (const bad of ['1,5', '1x5', 'abc', '1e', '1e+', '0x10', '+1', '-1', '1.2.3', '.', '1000000.01', '1e400']) {
      expect(parsePriceFields(typed(bad))).toBeNull()
    }
    // A cache read is held to the same rule.
    expect(parsePriceFields({ input: '1', output: '1', cacheRead: '1,5' })).toBeNull()
  })

  it('still reads a complete exponent, as the number inputs it replaced did', () => {
    expect(parsePriceFields(typed('1e-3'))?.input).toBe(0.001)
    expect(parsePriceFields(typed('1E3'))?.input).toBe(1000)
    expect(parsePriceFields(typed('2.5e+1'))?.input).toBe(25)
    expect(parsePriceFields({ input: '1', output: '2', cacheRead: '1e-3' })?.cacheRead).toBe(0.001)
  })

  it('refuses a long malformed entry without stalling', () => {
    const started = performance.now()
    expect(parsePriceFields(typed(`${'1'.repeat(50_000)}x`))).toBeNull()
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('treats rates that parse equal as the same, and an incomplete entry as different', () => {
    expect(samePrices(typed('2.00', '8'), typed('2', '8'))).toBe(true)
    expect(samePrices({ ...typed('2', '8'), cacheRead: '0.50' }, { ...typed('2', '8'), cacheRead: '0.5' })).toBe(true)
    expect(samePrices(typed('2', '9'), typed('2', '8'))).toBe(false)
    expect(samePrices(typed('2', ''), typed('2', '8'))).toBe(false)
    expect(samePrices(typed('2,0', '8'), typed('2', '8'))).toBe(false)
    expect(samePrices(emptyPriceFields, emptyPriceFields)).toBe(true)
  })

  it('sends nothing for a price retyped with other zeroes, and the new rate when it differs', () => {
    const stored = priceFieldsOf({ input: 2, output: 8, cacheRead: null })
    expect(priceChange(typed('2.00', '8.0'), stored)).toEqual({ prices: undefined, isInvalid: false })
    expect(priceChange(typed('2.5', '8'), stored).prices).toEqual({ input: 2.5, output: 8, cacheRead: null })
  })
})

describe('agent pricing', () => {
  it('fills the fields from a stored agent price, blank for none', () => {
    expect(priceFieldsOf({ input: 2, output: 8 })).toEqual({ input: '2', output: '8', cacheRead: '' })
  })

  it('sends nothing while both fields are as they opened, empty included', () => {
    expect(agentPriceChange(emptyPriceFields, emptyPriceFields)).toEqual({ prices: undefined, isInvalid: false })
    const opened = priceFieldsOf({ input: 2, output: 8 })
    expect(agentPriceChange(opened, opened)).toEqual({ prices: undefined, isInvalid: false })
  })

  it('sends input and output only, never a cache read', () => {
    const filled = { input: '1.5', output: '6', cacheRead: '' }
    expect(agentPriceChange(filled, emptyPriceFields)).toEqual({ prices: { input: 1.5, output: 6 }, isInvalid: false })
    expect(agentPriceChange({ input: '0', output: '0', cacheRead: '' }, filled).prices).toEqual({ input: 0, output: 0 })
  })

  it('is invalid for one field, a bad value, or emptying a stored price', () => {
    const opened = priceFieldsOf({ input: 2, output: 8 })
    expect(agentPriceChange({ input: '1', output: '', cacheRead: '' }, emptyPriceFields).isInvalid).toBe(true)
    expect(agentPriceChange({ input: '-1', output: '1', cacheRead: '' }, emptyPriceFields).isInvalid).toBe(true)
    expect(agentPriceChange({ input: 'x', output: '1', cacheRead: '' }, emptyPriceFields).isInvalid).toBe(true)
    expect(agentPriceChange(emptyPriceFields, opened)).toEqual({ prices: undefined, isInvalid: true })
  })
})
