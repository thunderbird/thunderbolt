/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgProviderConnection, orgSecret } from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { deploymentConnectionRowWhere, type DeploymentProvider } from './deployment-providers'
import { isStoredOrgUrl } from './url'

/*
 * The deployment's own provider connections, read on every request with no cache, so an admin's
 * change applies on every worker's next request. A connection that is off, removed or has no usable
 * key reads as null, the same as one never configured: a caller never holds a missing key, which an
 * SDK would fill in from the env.
 */

/** A deployment connection a caller can dial: its stored URL and the key bound to it. */
export type DeploymentConnection = { id: string; url: string; key: string }

/** Haystack's key is optional, and its workspace is part of the connection. */
export type HaystackDeploymentConnection = { id: string; url: string; key: string | null; workspace: string }

type ConnectionOf<P extends DeploymentProvider> = P extends 'haystack'
  ? HaystackDeploymentConnection
  : DeploymentConnection

/** Reads one provider's live, enabled deployment connection, or null. */
export type DeploymentConnectionReader = <P extends DeploymentProvider>(provider: P) => Promise<ConnectionOf<P> | null>

/** The live deployment connection of `provider`, on or off. */
const liveDeploymentConnectionWhere = (provider: DeploymentProvider) =>
  and(deploymentConnectionRowWhere(provider), isNull(orgProviderConnection.deletedAt))

export type DeploymentConnectionLogger = { warn: (context: Record<string, unknown>, message: string) => void }

/**
 * The reader over `database`: one indexed query per call, the connection joined to its key. A key bound to another
 * URL than the connection's reads as no key, and `log` says so, so it isn't mistaken for one never set.
 */
export const createDeploymentConnectionReader =
  (database: Pick<QueryableDatabase, 'select'>, log?: DeploymentConnectionLogger): DeploymentConnectionReader =>
  async <P extends DeploymentProvider>(provider: P) => {
    const [row] = await database
      .select({
        id: orgProviderConnection.id,
        url: orgProviderConnection.url,
        config: orgProviderConnection.config,
        value: orgSecret.value,
        boundUrl: orgSecret.boundUrl,
      })
      .from(orgProviderConnection)
      .leftJoin(orgSecret, eq(orgSecret.id, orgProviderConnection.secretId))
      .where(and(liveDeploymentConnectionWhere(provider), eq(orgProviderConnection.enabled, true)))
    if (!row) {
      return null
    }
    const bound = row.value !== null && row.boundUrl !== null && isStoredOrgUrl(row.boundUrl, row.url)
    const key = bound ? row.value : null
    if (row.value !== null && !bound) {
      log?.warn(
        { event: 'deployment_connection_key_unbound', provider },
        'The stored key is bound to another URL, so the connection reads as having no key',
      )
    }
    if (provider === 'haystack') {
      const { workspace } = row.config as { workspace?: string }
      return { id: row.id, url: row.url, key, workspace: workspace ?? '' } as ConnectionOf<P>
    }
    return key === null ? null : ({ id: row.id, url: row.url, key } as ConnectionOf<P>)
  }

/**
 * Whether the deployment has a connection row for `provider`, removed or not, on or off, with a key or
 * not. Boot checks use it: an admin's switch or removal must never decide whether the server starts, and it
 * fails only for a provider the env never configured.
 */
export const hasDeploymentConnection = async (
  database: Pick<QueryableDatabase, 'select'>,
  provider: DeploymentProvider,
) => {
  const rows = await database
    .select({ id: orgProviderConnection.id })
    .from(orgProviderConnection)
    .where(deploymentConnectionRowWhere(provider))
  return rows.length > 0
}
