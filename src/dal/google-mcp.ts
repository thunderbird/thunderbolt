/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { integrationsSecretsTable, mcpSecretsTable, mcpServersTable } from '../db/tables'
import {
  findGoogleMcpService,
  findGoogleMcpServiceByUrl,
  googleMcpServerIds,
  googleProductScopes,
  type GoogleMcpService,
} from '../integrations/google-mcp/services'
import { nowIso } from '../lib/utils'
import { createMcpServer, softDeleteMcpServers, updateMcpServer } from './mcp-servers'
import { setMcpServerCredentials, type McpOAuthCredentials, type McpServerCredentials } from './mcp-secrets'

const allGoogleServerIds = [...googleMcpServerIds]

/**
 * Drops the token the old REST Google integration kept in `integrations_secrets`. Connecting or
 * disconnecting supersedes it, so a later migration can never overwrite the newer choice.
 */
const deleteLegacyGoogleToken = (tx: AnyDrizzleDatabase) =>
  tx.delete(integrationsSecretsTable).where(eq(integrationsSecretsTable.provider, 'google'))

/**
 * Stores one Google consent as the credential of every enabled product's MCP server, creating
 * or reviving each server row, all in one transaction (a server row without its credential
 * would connect unauthenticated). Google does not rotate refresh tokens, so each row can
 * refresh its own copy independently. Products the deployment no longer enables are removed,
 * and so is the old integration's token. Nothing commits once `signal` aborts.
 */
export const saveGoogleMcpConnection = async (
  db: AnyDrizzleDatabase,
  services: readonly GoogleMcpService[],
  credentials: McpOAuthCredentials,
  { enabled = true, signal }: { enabled?: boolean; signal?: AbortSignal } = {},
): Promise<void> => {
  // The flow validated `resource` for the product it ran against; the others are not pinned to it.
  const { resource, ...sharedCredentials } = credentials
  await db.transaction(async (tx) => {
    signal?.throwIfAborted()
    for (const service of services) {
      const ownResource = resource && findGoogleMcpServiceByUrl(resource) === service ? { resource } : {}
      // Credential before the row, as `createMcpServerWithCredentials` does.
      await setMcpServerCredentials(tx, service.serverId, {
        ...sharedCredentials,
        ...ownResource,
        approvedUrl: service.url,
      })
      const row = { name: service.title, type: 'http' as const, url: service.url, enabled: enabled ? 1 : 0 }
      const existing = await tx
        .select({ id: mcpServersTable.id })
        .from(mcpServersTable)
        .where(eq(mcpServersTable.id, service.serverId))
        .get()
      if (existing) {
        await updateMcpServer(tx, service.serverId, { ...row, deletedAt: null })
      } else {
        await createMcpServer(tx, { id: service.serverId, ...row })
      }
    }
    const enabledIds = new Set(services.map((service) => service.serverId))
    await softDeleteMcpServers(
      tx,
      allGoogleServerIds.filter((id) => !enabledIds.has(id)),
    )
    await deleteLegacyGoogleToken(tx)
    signal?.throwIfAborted()
  })
}

/**
 * Removes every Google product server and its credential (soft-deleting the rows, deleting the
 * device-local credentials), and any token left by the old integration. No revocation is sent to Google.
 */
export const deleteGoogleMcpConnection = async (db: AnyDrizzleDatabase): Promise<void> => {
  await db.transaction(async (tx) => {
    await softDeleteMcpServers(tx, allGoogleServerIds)
    await deleteLegacyGoogleToken(tx)
  })
}

/** Turns every connected Google product on or off together, keeping the credentials. */
export const setGoogleMcpEnabled = async (db: AnyDrizzleDatabase, enabled: boolean): Promise<void> => {
  await db
    .update(mcpServersTable)
    .set({ enabled: enabled ? 1 : 0, updatedAt: nowIso() })
    .where(and(inArray(mcpServersTable.id, allGoogleServerIds), isNull(mcpServersTable.deletedAt)))
}

type GoogleMcpStatus = {
  connected: boolean
  enabled: boolean
  email: string | null
  /** Some product's token lacks scopes it needs, e.g. one carried over from the old Google integration. */
  needsReconnect: boolean
}

type GoogleConnectionRow = { id: string; enabled: boolean; credentials: McpOAuthCredentials }

/** A token without a recorded scope is assumed to carry what was asked for. */
const lacksScopes = (row: GoogleConnectionRow): boolean => {
  const service = findGoogleMcpService(row.id)
  const granted = row.credentials.scope?.split(' ')
  return !!service && !!granted && googleProductScopes([service]).some((scope) => !granted.includes(scope))
}

/** Whether Google is connected (any product holds an OAuth credential), enabled, as which account, and whether it needs a new consent. */
export const getGoogleMcpStatus = async (db: AnyDrizzleDatabase): Promise<GoogleMcpStatus> => {
  const rows = await db
    .select({ id: mcpServersTable.id, enabled: mcpServersTable.enabled, credentials: mcpSecretsTable.credentials })
    .from(mcpServersTable)
    .innerJoin(mcpSecretsTable, eq(mcpSecretsTable.id, mcpServersTable.id))
    .where(and(inArray(mcpServersTable.id, allGoogleServerIds), isNull(mcpServersTable.deletedAt)))
  const connectedRows = rows
    .map((row) => ({
      id: row.id,
      enabled: row.enabled === 1,
      credentials: JSON.parse(row.credentials ?? 'null') as McpServerCredentials | null,
    }))
    .filter((row): row is GoogleConnectionRow => row.credentials?.type === 'oauth')
  return {
    connected: connectedRows.length > 0,
    enabled: connectedRows.some((row) => row.enabled),
    email: connectedRows.find((row) => row.credentials.profile?.email)?.credentials.profile?.email ?? null,
    needsReconnect: connectedRows.some(lacksScopes),
  }
}
