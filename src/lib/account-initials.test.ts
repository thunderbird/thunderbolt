/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { accountInitials } from './account-initials'

describe('accountInitials', () => {
  it('takes the first and last word of a name', () => {
    expect(accountInitials('Alex Kim', 'alex@acme.com')).toBe('AK')
    expect(accountInitials('Mary Ann van Dyke', null)).toBe('MD')
  })

  it('uses one letter for a one-word name', () => {
    expect(accountInitials('alex', null)).toBe('A')
  })

  it('falls back to the email for a missing or blank name', () => {
    expect(accountInitials(null, 'rsaavedra@thunderbird.net')).toBe('R')
    expect(accountInitials('   ', 'sam@acme.com')).toBe('S')
  })

  it('returns an empty string when there is nothing to use', () => {
    expect(accountInitials('', '')).toBe('')
  })

  it('keeps astral characters whole', () => {
    expect(accountInitials('𝒜da Lovelace', null)).toBe('𝒜L')
  })
})
