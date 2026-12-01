/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgProviderConnection } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import { orgDeploymentUrls, orgProviderDefaultUrls } from '@shared/org-connections'
import { and, eq } from 'drizzle-orm'

/**
 * The providers the deployment configures through its env, each imported once into a deployment connection:
 * its display name, the variables the import reads, and the URL a connection gets when the env names none. The
 * Anthropic and Tinfoil defaults are the ones `settings` falls back to, from the same constants.
 */
export const deploymentProviders = {
  anthropic: {
    name: 'Anthropic',
    keyVar: 'ANTHROPIC_API_KEY',
    urlVar: 'ANTHROPIC_BASE_URL',
    defaultUrl: orgProviderDefaultUrls.anthropic,
  },
  tinfoil: {
    name: 'Tinfoil',
    keyVar: 'TINFOIL_API_KEY',
    urlVar: 'TINFOIL_ENCLAVE_URL',
    defaultUrl: orgDeploymentUrls.tinfoil,
  },
  fireworks: {
    name: 'Fireworks',
    keyVar: 'FIREWORKS_API_KEY',
    urlVar: null,
    defaultUrl: orgProviderDefaultUrls.fireworks,
  },
  exa: { name: 'Exa', keyVar: 'EXA_API_KEY', urlVar: null, defaultUrl: orgDeploymentUrls.exa },
  // Imported only when its URL variable is set, so it has no default.
  haystack: { name: 'Haystack', keyVar: 'HAYSTACK_API_KEY', urlVar: 'HAYSTACK_BASE_URL', defaultUrl: null },
} as const satisfies Record<string, { name: string; keyVar: string; urlVar: string | null; defaultUrl: string | null }>

export type DeploymentProvider = keyof typeof deploymentProviders

/** The deployment connection row of `provider` in this org, removed or not: the import's unique key. */
export const deploymentConnectionRowWhere = (provider: DeploymentProvider) =>
  and(
    eq(orgProviderConnection.orgId, getCurrentOrganizationId()),
    eq(orgProviderConnection.provider, provider),
    eq(orgProviderConnection.origin, 'deployment'),
  )
