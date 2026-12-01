/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OrgProviderType } from './org-connections'

/** How a built-in model is reached: directly with a provider's key, or through the Tinfoil enclave. */
export type OrgCatalogModelTransport = 'direct' | 'tinfoil'

/**
 * A built-in (catalog) model as the admin API shows it, with its on/off switch. A switch applies to everyone,
 * people who aren't members included. `connection` is the deployment connection it runs on, or null when the
 * deployment has none.
 */
export type OrgCatalogModel = {
  slug: string
  name: string
  description: string | null
  transport: OrgCatalogModelTransport
  provider: OrgProviderType
  enabled: boolean
  connection: { id: string; enabled: boolean } | null
}

export type OrgCatalogModelsResponse = { items: OrgCatalogModel[] }

export type UpdateOrgCatalogModelBody = { enabled: boolean }
