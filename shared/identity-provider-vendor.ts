/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The identity providers whose logo the app shows beside a connection. The backend works it out
 * from the connection's URLs (`backend/src/identity/identity-provider-vendor.ts`).
 */
export type IdentityProviderVendor = 'entra' | 'okta' | 'auth0' | 'google' | 'keycloak' | 'authentik'
