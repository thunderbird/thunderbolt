/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { mcpSecretsTable, mcpServersTable } from '../db/tables'
import {
  findGoogleMcpService,
  googleMcpServerIds,
  googleProductScopes,
  type GoogleMcpService,
} from '../integrations/google-mcp/services'
import { nowIso } from '../lib/utils'
import { softDeleteMcpServers } from './mcp-servers'
import { setMcpServerCredentials, type McpServerCredentials } from './mcp-secrets'

type GoogleOAuthCredentials = Extract<McpServerCredentials, { type: 'oauth' }>

const allGoogleServerIds = [...googleMcpServerIds]

/**
 * Stores one Google consent as the credential of every enabled product's MCP server, creating
 * or reviving each server row, all in one transaction (a server row without its credential
 * would connect unauthenticated). Google does not rotate refresh tokens, so each row can
 * refresh its own copy independently. Products the deployment no longer enables are removed.
 */
export const saveGoogleMcpConnection = async (
  db: AnyDrizzleDatabase,
  services: readonly GoogleMcpService[],
  credentials: GoogleOAuthCredentials,
  { enabled = true }: { enabled?: boolean } = {},
): Promise<void> => {
  await db.transaction(async (tx) => {
    for (const service of services) {
      const existing = await tx
        .select({ id: mcpServersTable.id })
        .from(mcpServersTable)
        .where(eq(mcpServersTable.id, service.serverId))
        .get()
      const row = {
        name: service.title,
        type: 'http' as const,
        url: service.url,
        enabled: enabled ? 1 : 0,
        deletedAt: null,
      }
      if (existing) {
        await tx
          .update(mcpServersTable)
          .set({ ...row, updatedAt: nowIso() })
          .where(eq(mcpServersTable.id, service.serverId))
      } else {
        await tx.insert(mcpServersTable).values({ id: service.serverId, ...row })
      }
      await setMcpServerCredentials(tx, service.serverId, { ...credentials, approvedUrl: service.url })
    }
    const enabledIds = new Set(services.map((service) => service.serverId))
    await softDeleteMcpServers(
      tx,
      allGoogleServerIds.filter((id) => !enabledIds.has(id)),
    )
  })
}

/** Removes every Google product server and its credential (soft-deleting the rows). No revocation is sent to Google. */
export const deleteGoogleMcpConnection = async (db: AnyDrizzleDatabase): Promise<void> => {
  await db.transaction((tx) => softDeleteMcpServers(tx, allGoogleServerIds))
}

/** Turns every connected Google product on or off together, keeping the credentials. */
export const setGoogleMcpEnabled = async (db: AnyDrizzleDatabase, enabled: boolean): Promise<void> => {
  await db
    .update(mcpServersTable)
    .set({ enabled: enabled ? 1 : 0, updatedAt: nowIso() })
    .where(and(inArray(mcpServersTable.id, allGoogleServerIds), isNull(mcpServersTable.deletedAt)))
}

export type GoogleMcpStatus = {
  connected: boolean
  enabled: boolean
  email: string | null
  /** Some product's token lacks scopes it needs, e.g. one carried over from the old Google integration. */
  needsReconnect: boolean
}

type GoogleConnectionRow = { id: string; enabled: boolean; credentials: GoogleOAuthCredentials }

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
  const connected = rows
    .map((row) => ({ id: row.id, enabled: row.enabled === 1, credentials: JSON.parse(row.credentials ?? 'null') }))
    .filter((row): row is GoogleConnectionRow => row.credentials?.type === 'oauth')
  return {
    connected: connected.length > 0,
    enabled: connected.some((row) => row.enabled),
    email: connected.find((row) => row.credentials.profile?.email)?.credentials.profile?.email ?? null,
    needsReconnect: connected.some(lacksScopes),
  }
}
