/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { maskOrgUrlCredentials } from './org-connections'

describe('maskOrgUrlCredentials', () => {
  it('leaves a URL with no userinfo, query or fragment as it is', () => {
    expect(maskOrgUrlCredentials('https://api.example.com/v1')).toBe('https://api.example.com/v1')
  })

  it('masks the userinfo, a password-only one included', () => {
    expect(maskOrgUrlCredentials('https://user:pass@gw.example.com/v1')).toBe('https://***@gw.example.com/v1')
    expect(maskOrgUrlCredentials('https://:pass@gw.example.com/')).toBe('https://***@gw.example.com/')
  })

  it('masks the query and the fragment, keeping the port and path', () => {
    expect(maskOrgUrlCredentials('http://gw.internal:8080/v1?token=abc#frag')).toBe(
      'http://gw.internal:8080/v1?***#***',
    )
  })

  it('leaves text that is not a URL as it is', () => {
    expect(maskOrgUrlCredentials('not a url')).toBe('not a url')
  })
})
