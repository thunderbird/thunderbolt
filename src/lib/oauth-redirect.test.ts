/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { getOAuthRedirectUri } from './oauth-redirect'

describe('getOAuthRedirectUri', () => {
  const locationDescriptor = Object.getOwnPropertyDescriptor(window, 'location')

  afterEach(() => {
    if (locationDescriptor) {
      Object.defineProperty(window, 'location', locationDescriptor)
    }
  })

  it('returns web callback for non-Tauri environment', () => {
    const mockLocation = { origin: 'https://app.example.com' } as Location
    Object.defineProperty(window, 'location', {
      value: mockLocation,
      writable: true,
      configurable: true,
    })

    const uri = getOAuthRedirectUri()

    expect(uri).toBe('https://app.example.com/oauth/callback')
  })
})
