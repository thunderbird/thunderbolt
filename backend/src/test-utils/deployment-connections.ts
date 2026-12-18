/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgAgent, orgProviderConnection, orgSecret } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type {
  DeploymentConnection,
  DeploymentConnectionReader,
  HaystackDeploymentConnection,
} from '@/org/deployment-connections'
import { deploymentProviders, type DeploymentProvider } from '@/org/deployment-providers'
import { seedOrgModels } from '@/org/seed-models'
import { and, eq, isNull } from 'drizzle-orm'
import { lastFour } from '@/org/secrets'

type ConnectionInput = { url?: string; key: string }
type HaystackInput = { url?: string; key?: string | null; workspace?: string }

/** The URL each provider's deployment row is imported with when the env names none, as the import stores it. */
export const deploymentDefaultUrls = Object.fromEntries(
  Object.entries(deploymentProviders).map(([provider, { defaultUrl }]) => [
    provider,
    new URL(defaultUrl ?? 'https://haystack.example.test').href,
  ]),
) as Record<DeploymentProvider, string>

/**
 * An in-memory deployment connection reader for route tests that don't need a database. Providers
 * left out read as not configured.
 */
export const connectionsFrom = (
  connections: Partial<Record<Exclude<DeploymentProvider, 'haystack'>, ConnectionInput>> & { haystack?: HaystackInput },
): DeploymentConnectionReader =>
  (async (provider: DeploymentProvider) => {
    if (provider === 'haystack') {
      const haystack = connections.haystack
      return haystack
        ? ({
            id: 'deployment-haystack',
            url: haystack.url ?? deploymentDefaultUrls.haystack,
            key: haystack.key ?? null,
            workspace: haystack.workspace ?? 'default',
          } satisfies HaystackDeploymentConnection)
        : null
    }
    const connection = connections[provider]
    return connection
      ? ({
          id: `deployment-${provider}`,
          url: connection.url ?? deploymentDefaultUrls[provider],
          key: connection.key,
        } satisfies DeploymentConnection)
      : null
  }) as DeploymentConnectionReader

export type SeedDeploymentConnectionInput = {
  provider: DeploymentProvider
  url?: string
  /** Omit for a row with no key. */
  key?: string
  /** The URL the key is bound to; defaults to `url`. */
  boundUrl?: string
  enabled?: boolean
  workspace?: string
}

/** Seed a deployment connection row (and its key) as the startup import writes one. Returns its id. */
export const seedDeploymentConnection = async (
  database: QueryableDatabase,
  {
    provider,
    url = deploymentDefaultUrls[provider],
    key,
    boundUrl = url,
    enabled = true,
    workspace,
  }: SeedDeploymentConnectionInput,
) => {
  const orgId = getCurrentOrganizationId()
  const secretId = key === undefined ? null : crypto.randomUUID()
  if (secretId && key !== undefined) {
    await database.insert(orgSecret).values({ id: secretId, orgId, value: key, last4: lastFour(key), boundUrl })
  }
  const id = crypto.randomUUID()
  await database.insert(orgProviderConnection).values({
    id,
    orgId,
    provider,
    name: provider,
    url,
    config: provider === 'haystack' ? { workspace: workspace ?? 'default' } : {},
    secretId,
    origin: 'deployment',
    enabled,
  })
  return id
}

/** Seed a Haystack pipeline as the startup import writes one: an `org_agent` keyed and named by its slug. */
export const seedDeploymentAgent = async (
  database: QueryableDatabase,
  {
    slug,
    connectionId,
    name = slug,
    enabled = true,
    files = false,
  }: { slug: string; connectionId: string; name?: string; enabled?: boolean; files?: boolean },
) => {
  await database.insert(orgAgent).values({
    id: slug,
    orgId: getCurrentOrganizationId(),
    name,
    url: null,
    category: 'extensible',
    providerConnectionId: connectionId,
    origin: 'deployment',
    deploymentKey: slug,
    config: { pipelineName: `${slug}-pipeline`, pipelineId: `${slug}-uuid`, supportedContent: { text: true, files } },
    enabled,
  })
}

/**
 * Seed the Anthropic and Tinfoil deployment connections, then the bundled models on them, as boot does. A
 * provider that already has a deployment connection keeps it, so a database shared across tests is seeded once.
 */
export const seedManagedModels = async (database: Parameters<typeof seedOrgModels>[0]) => {
  const existing = await database
    .select({ provider: orgProviderConnection.provider })
    .from(orgProviderConnection)
    .where(and(eq(orgProviderConnection.origin, 'deployment'), isNull(orgProviderConnection.deletedAt)))
  for (const provider of ['anthropic', 'tinfoil'] as const) {
    if (!existing.some((row) => row.provider === provider)) {
      await seedDeploymentConnection(database, { provider, key: `seeded-${provider}-key` })
    }
  }
  await seedOrgModels(database)
}
