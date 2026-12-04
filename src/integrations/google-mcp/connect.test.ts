/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { googleConsentScope } from './connect'
import { googleMcpServices } from './services'

const scopesOf = (scope: string) => scope.split(' ')

describe('googleConsentScope', () => {
  it('asks for the account identity and each enabled product', () => {
    const scopes = scopesOf(googleConsentScope([googleMcpServices.gmail, googleMcpServices.calendar]))
    expect(scopes).toEqual(expect.arrayContaining(['openid', 'email', 'profile']))
    expect(scopes).toContain('https://www.googleapis.com/auth/gmail.modify')
    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.events')
    expect(scopes).not.toContain('https://www.googleapis.com/auth/drive.readonly')
  })

  it('requests a scope shared by several products once', () => {
    const scopes = scopesOf(googleConsentScope([googleMcpServices.drive, googleMcpServices.docs]))
    expect(scopes.filter((scope) => scope === 'https://www.googleapis.com/auth/drive.readonly')).toHaveLength(1)
    expect(scopes).toContain('https://www.googleapis.com/auth/documents')
  })
})
