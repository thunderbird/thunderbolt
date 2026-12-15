/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'

import { deletionDate, effectiveRetention, isAllowed, isLocked, kindOf } from './retention-model'

describe('retention model', () => {
  it('groups durations under auto-delete', () => {
    expect(kindOf('keep')).toBe('keep')
    expect(kindOf('7d')).toBe('auto')
    expect(kindOf('3mo')).toBe('auto')
    expect(kindOf('incognito')).toBe('incognito')
  })

  it('counts deletion dates from the pinned anchor', () => {
    expect(deletionDate('7d')).toEqual(new Date(2026, 11, 21))
    expect(deletionDate('30d')).toEqual(new Date(2027, 0, 13))
    expect(deletionDate('3mo')).toEqual(new Date(2027, 2, 14))
  })

  it('lets a 30-day cap allow shorter choices only', () => {
    expect(isAllowed('7d', 'max30d')).toBe(true)
    expect(isAllowed('incognito', 'max30d')).toBe(true)
    expect(isAllowed('3mo', 'max30d')).toBe(false)
    expect(isAllowed('keep', 'max30d')).toBe(false)
  })

  it('falls back to the policy value when a choice is not allowed', () => {
    expect(effectiveRetention('keep', 'max30d')).toBe('30d')
    expect(effectiveRetention('7d', 'max30d')).toBe('7d')
    expect(effectiveRetention('keep', 'incognito')).toBe('incognito')
    expect(effectiveRetention('3mo', 'none')).toBe('3mo')
  })

  it('locks only the fixed policies', () => {
    expect(isLocked('none')).toBe(false)
    expect(isLocked('max30d')).toBe(false)
    expect(isLocked('fixed30d')).toBe(true)
    expect(isLocked('incognito')).toBe(true)
  })
})
