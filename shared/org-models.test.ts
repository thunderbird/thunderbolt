/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { isExactPrice, maxOrgModelPriceUsdPerMTok, nanoToUsdPerMTok, usdPerMTokToNano } from './org-models'

describe('isExactPrice', () => {
  it('accepts prices with up to three decimals, which store without rounding', () => {
    for (const price of [0, 0.001, 0.1, 0.3, 1.5, 2.001, 123.456, maxOrgModelPriceUsdPerMTok]) {
      expect(isExactPrice(price)).toBe(true)
      expect(nanoToUsdPerMTok(usdPerMTokToNano(price))).toBe(price)
    }
  })

  it('refuses a positive price that would store as zero, and one that rounds to its neighbour', () => {
    for (const price of [0.0004, 2.0004, 1e-7, 0.0015]) {
      expect(isExactPrice(price)).toBe(false)
    }
  })
})
