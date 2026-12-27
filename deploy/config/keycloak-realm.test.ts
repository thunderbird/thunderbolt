/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import realm from './keycloak-realm.json'

describe('bundled Keycloak realm', () => {
  test('does not let visitors register themselves', () => {
    expect(realm.registrationAllowed).toBe(false)
  })

  test('keeps browser SSO available to existing users', () => {
    expect(realm.enabled).toBe(true)
    expect(realm.loginWithEmailAllowed).toBe(true)
    const oidc = realm.clients.find((client) => client.clientId === 'thunderbolt-app')
    expect(oidc).toMatchObject({
      enabled: true,
      standardFlowEnabled: true,
      directAccessGrantsEnabled: false,
      publicClient: false,
    })
    expect(oidc?.defaultClientScopes).toContain('email')
    expect(realm.clients.find((client) => client.protocol === 'saml')?.enabled).toBe(true)
  })
})
