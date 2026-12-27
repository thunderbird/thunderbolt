/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { IdentityProviderVendor } from '@shared/identity-provider-vendor'

const entraHosts = [
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.partner.microsoftonline.cn',
  'login.windows.net',
  'sts.windows.net',
]

/** Whether `host` is `domain` or one of its subdomains. */
const isOnDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)

/** A Keycloak realm's path, `/realms/<realm>` (after `/auth` on servers before Keycloak 17), and anything under it. */
const keycloakRealmPath = /^(\/auth)?\/realms\/[^/]+(\/|$)/

/**
 * The identity provider an issuer or IdP URL belongs to, from the vendors' own hosts (Entra, its
 * sovereign clouds and External ID; Okta; Auth0; Google) or the path their self-hosted servers use
 * (Keycloak's `/realms/<realm>`, authentik's `/application/o/`). Null for anything else, a custom
 * domain in front of a hosted vendor included, and for a value that isn't a URL.
 */
export const detectIdentityProvider = (urlOrIssuer: string | null): IdentityProviderVendor | null => {
  if (!urlOrIssuer || !URL.canParse(urlOrIssuer)) {
    return null
  }
  const { hostname: host, pathname } = new URL(urlOrIssuer)
  if (entraHosts.includes(host) || isOnDomain(host, 'ciamlogin.com')) {
    return 'entra'
  }
  if (['okta.com', 'oktapreview.com', 'okta-emea.com'].some((domain) => isOnDomain(host, domain))) {
    return 'okta'
  }
  if (isOnDomain(host, 'auth0.com')) {
    return 'auth0'
  }
  if (host === 'accounts.google.com') {
    return 'google'
  }
  if (keycloakRealmPath.test(pathname)) {
    return 'keycloak'
  }
  if (pathname.includes('/application/o/')) {
    return 'authentik'
  }
  return null
}
