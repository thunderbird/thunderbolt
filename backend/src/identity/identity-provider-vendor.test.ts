/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { IdentityProviderVendor } from '@shared/identity-provider-vendor'
import { describe, expect, it } from 'bun:test'
import { detectIdentityProvider } from './identity-provider-vendor'

describe('detectIdentityProvider', () => {
  it.each<[string, IdentityProviderVendor]>([
    ['https://login.microsoftonline.com/tenant-id/v2.0', 'entra'],
    ['https://sts.windows.net/tenant-id/', 'entra'],
    ['https://login.microsoftonline.us/tenant-id/v2.0', 'entra'],
    ['https://login.partner.microsoftonline.cn/tenant-id/v2.0', 'entra'],
    ['https://login.windows.net/tenant-id/', 'entra'],
    ['https://acme.ciamlogin.com/tenant-id/v2.0', 'entra'],
    ['HTTPS://LOGIN.MICROSOFTONLINE.COM/tenant', 'entra'],
    ['https://acme.okta.com/oauth2/default', 'okta'],
    ['https://acme.oktapreview.com', 'okta'],
    ['https://acme.okta-emea.com', 'okta'],
    ['http://www.okta.com/exk1234', 'okta'],
    ['https://acme.eu.auth0.com/', 'auth0'],
    ['https://accounts.google.com', 'google'],
    ['https://sso.acme.test/realms/acme', 'keycloak'],
    ['https://sso.acme.test/auth/realms/acme/', 'keycloak'],
    ['http://localhost:8280/realms/thunderbolt/protocol/saml', 'keycloak'],
    ['https://auth.acme.test/application/o/thunderbolt/', 'authentik'],
  ])('reads %s as %s', (value, vendor) => {
    expect(detectIdentityProvider(value)).toBe(vendor)
  })

  it('knows no vendor behind a custom domain, on a look-alike host, or for a realm deeper in the path', () => {
    expect(detectIdentityProvider('https://login.acme.test/oauth2/default')).toBeNull()
    expect(detectIdentityProvider('https://notokta.com')).toBeNull()
    expect(detectIdentityProvider('https://okta.com.evil.test')).toBeNull()
    expect(detectIdentityProvider('https://evil.test/login.microsoftonline.com')).toBeNull()
    // ForgeRock / PingAM issuers carry realms too.
    expect(detectIdentityProvider('https://am.acme.test/am/oauth2/realms/root/realms/alpha')).toBeNull()
    expect(detectIdentityProvider('https://sso.acme.test/realms/')).toBeNull()
  })

  it('answers null for a value that is not a URL, without throwing', () => {
    expect(detectIdentityProvider(null)).toBeNull()
    expect(detectIdentityProvider('')).toBeNull()
    expect(detectIdentityProvider('urn:example:idp')).toBeNull()
    expect(detectIdentityProvider('acme.okta.com')).toBeNull()
    expect(detectIdentityProvider('http://')).toBeNull()
  })
})
