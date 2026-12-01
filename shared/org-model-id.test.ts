/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { isOrgModelId, parseOrgModelId, toOrgModelId } from './org-model-id'

describe('org model ids', () => {
  it('round-trips an org model id', () => {
    expect(toOrgModelId('abc')).toBe('org:abc')
    expect(parseOrgModelId(toOrgModelId('abc'))).toBe('abc')
  })

  it('reads only `org:<id>`', () => {
    expect(parseOrgModelId('org:')).toBeNull()
    expect(parseOrgModelId('opus-5-5')).toBeNull()
    expect(parseOrgModelId(undefined)).toBeNull()
    expect(isOrgModelId('org:abc')).toBe(true)
    expect(isOrgModelId(null)).toBe(false)
  })
})
