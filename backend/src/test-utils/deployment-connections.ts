/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgAgent, orgProviderConnection, orgSecret, orgResourceGrant, orgMembership, user } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type { DeploymentConnection, DeploymentConnectionReader } from '@/org/deployment-connections'
import { deploymentProviders, type DeploymentProvider } from '@/org/deployment-providers'
import { seedOrgModels } from '@/org/seed-models'
import { and, eq, isNull } from 'drizzle-orm'
import { seedLocalGroup } from './org-groups'
import { lastFour } from '@/org/secrets'

type ConnectionInput = { url?: string; key: string }

/** The URL each provider's deployment row is imported with when the env names none, as the import stores it. */
export const deploymentDefaultUrls = Object.fromEntries(
  Object.entries(deploymentProviders).map(([provider, { defaultUrl }]) => [provider, new URL(defaultUrl).href]),
) as Record<DeploymentProvider, string>

/**
 * An in-memory deployment connection reader for route tests that don't need a database. Providers
 * left out read as not configured.
 */
export const connectionsFrom =
  (connections: Partial<Record<DeploymentProvider, ConnectionInput>>): DeploymentConnectionReader =>
  async (provider) => {
    const connection = connections[provider]
    return connection
      ? ({
          id: `deployment-${provider}`,
          url: connection.url ?? deploymentDefaultUrls[provider],
          key: connection.key,
        } satisfies DeploymentConnection)
      : null
  }

export type SeedDeploymentConnectionInput = {
  provider: DeploymentProvider
  url?: string
  /** Omit for a row with no key. */
  key?: string
  /** The URL the key is bound to; defaults to `url`. */
  boundUrl?: string
  enabled?: boolean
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
    secretId,
    origin: 'deployment',
    enabled,
  })
  return id
}

/** Seed a workspace and an admin pipeline. */
export const seedHaystackAgent = async (
  db: QueryableDatabase,
  {
    id = 'rag',
    url = 'https://haystack.test/api/v1/workspaces/ws-test',
    key,
  }: { id?: string; url?: string; key?: string } = {},
) => {
  const orgId = getCurrentOrganizationId()
  const connectionId = crypto.randomUUID()
  const secretId = key ? crypto.randomUUID() : null
  if (key && secretId) {
    await db.insert(orgSecret).values({ id: secretId, orgId, value: key, last4: lastFour(key), boundUrl: url })
  }
  await db
    .insert(orgProviderConnection)
    .values({ id: connectionId, orgId, provider: 'haystack', name: id, url, secretId })
  await db.insert(orgAgent).values({
    id,
    orgId,
    name: id,
    providerConnectionId: connectionId,
    config: {
      pipelineName: `${id}-pipeline`,
      pipelineId: `${id}-uuid`,
      supportedContent: { text: true, files: false },
    },
  })
  return connectionId
}

/** Grant a test account pipeline access via its own group. */
export const grantHaystackAgent = async (db: QueryableDatabase, email: string, agentId = 'rag') => {
  const orgId = getCurrentOrganizationId()
  const [member] = await db
    .select({ id: orgMembership.id })
    .from(orgMembership)
    .innerJoin(user, eq(user.id, orgMembership.userId))
    .where(eq(user.email, email))
  const localGroupId = crypto.randomUUID()
  await seedLocalGroup(db, localGroupId, [member.id])
  await db
    .insert(orgResourceGrant)
    .values({ id: crypto.randomUUID(), orgId, resourceType: 'agent', resourceId: agentId, localGroupId })
  return localGroupId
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
