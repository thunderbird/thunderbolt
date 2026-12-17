/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { mcpSecretsTable, mcpServersTable } from '../db/tables'
import { clearNullableColumns, nowIso } from '../lib/utils'
import { deleteMcpServerCredentials, setMcpServerCredentials, type McpServerCredentials } from './mcp-secrets'
import { type McpServer, type McpServerRow } from '@/types'
import type { DrizzleQueryWithPromise } from '@/types'

/**
 * Gets all MCP servers from the database (excluding soft-deleted)
 */
export const getAllMcpServers = (db: AnyDrizzleDatabase) => {
  const query = db.select().from(mcpServersTable).where(isNull(mcpServersTable.deletedAt))
  return query as typeof query & DrizzleQueryWithPromise<McpServer>
}

/**
 * Gets all remote (HTTP / SSE / iroh) MCP servers with non-null URLs from the database (excluding soft-deleted).
 * Local (stdio) servers are excluded — they have no URL and are connected via a different transport. An iroh
 * server's `url` carries the bridge NodeId/ticket, so it satisfies the non-null-url filter the same way.
 */
export const getRemoteMcpServers = (db: AnyDrizzleDatabase) => {
  const query = db
    .select()
    .from(mcpServersTable)
    .where(
      and(
        inArray(mcpServersTable.type, ['http', 'sse', 'iroh']),
        isNotNull(mcpServersTable.url),
        isNull(mcpServersTable.deletedAt),
      ),
    )
  return query as typeof query & DrizzleQueryWithPromise<McpServer>
}

/**
 * Soft deletes an MCP server by ID (sets deletedAt datetime)
 * Scrubs all non-enum data for privacy
 * Only updates records that haven't been deleted yet to preserve original deletion datetimes
 */
export const deleteMcpServer = async (db: AnyDrizzleDatabase, id: string): Promise<void> => {
  await db.transaction((tx) => softDeleteMcpServers(tx, [id]))
}

/**
 * The statements behind {@link deleteMcpServer}, for several servers, run on the caller's
 * transaction: the database does not support nested transactions.
 */
export const softDeleteMcpServers = async (tx: AnyDrizzleDatabase, ids: readonly string[]): Promise<void> => {
  await tx.delete(mcpSecretsTable).where(inArray(mcpSecretsTable.id, [...ids]))
  await tx
    .update(mcpServersTable)
    .set({ ...clearNullableColumns(mcpServersTable), deletedAt: nowIso() })
    .where(and(inArray(mcpServersTable.id, [...ids]), isNull(mcpServersTable.deletedAt)))
}

/**
 * Creates a new MCP server
 */
export const createMcpServer = async (
  db: AnyDrizzleDatabase,
  data: Partial<McpServer> & Pick<McpServer, 'id' | 'name'>,
): Promise<void> => {
  await db.insert(mcpServersTable).values(data)
}

/**
 * Creates an MCP server together with its optional on-device credentials in a
 * single transaction. `useMcpSync` connects on the new `mcp_servers` row and
 * reads the secret at connect time, so the secret must commit alongside the row
 * — a partial write would orphan the secret or connect unauthenticated.
 * Symmetric to {@link deleteMcpServer}.
 */
export const createMcpServerWithCredentials = async (
  db: AnyDrizzleDatabase,
  data: Partial<McpServer> & Pick<McpServer, 'id' | 'name'>,
  credentials?: McpServerCredentials,
): Promise<void> => {
  await db.transaction(async (tx) => {
    if (credentials) {
      await setMcpServerCredentials(tx, data.id, { ...credentials, approvedUrl: data.url ?? undefined })
    }
    await createMcpServer(tx, data)
  })
}

/**
 * Patches an MCP server row (and bumps updatedAt). The patch must NOT include
 * `id` or `createdAt`; touch only mutable columns. No-op when the id doesn't
 * match (the update silently affects zero rows).
 */
export const updateMcpServer = async (
  db: AnyDrizzleDatabase,
  id: string,
  patch: Partial<Omit<McpServer, 'id' | 'createdAt'>>,
): Promise<void> => {
  await db
    .update(mcpServersTable)
    .set({ ...patch, updatedAt: nowIso() })
    .where(eq(mcpServersTable.id, id))
}

/** Updates only the enabled flag through the MCP DAL boundary. */
export const updateMcpServerEnabled = async (db: AnyDrizzleDatabase, id: string, enabled: boolean): Promise<void> => {
  await updateMcpServer(db, id, { enabled: enabled ? 1 : 0 })
}

/** Enable an unchanged active connection, cancelling queued writes when its originating action ends. */
export const enableMcpServerIfCurrent = async (
  db: AnyDrizzleDatabase,
  id: string,
  expectedUrl: string | null,
  signal: AbortSignal,
): Promise<McpServerRow | null> =>
  db.transaction(async (tx) => {
    signal.throwIfAborted()
    const rows = await tx
      .update(mcpServersTable)
      .set({ enabled: 1, updatedAt: nowIso() })
      .where(
        and(
          eq(mcpServersTable.id, id),
          isNull(mcpServersTable.deletedAt),
          expectedUrl === null ? isNull(mcpServersTable.url) : eq(mcpServersTable.url, expectedUrl),
        ),
      )
      .returning()
    signal.throwIfAborted()
    return rows[0] ?? null
  })

/**
 * Updates an MCP server row and (optionally) its on-device credentials in a
 * single transaction. Symmetric to {@link createMcpServerWithCredentials}.
 * A new credential is bound to the server's URL after the patch.
 * `credentials` semantics:
 *   - `undefined`: leave existing credential alone (e.g. rename without touching the token).
 *     It stays bound to the URL it was saved for, so a new destination never receives it.
 *   - `null`: delete existing credential (user cleared the bearer field)
 *   - object: replace existing credential
 */
export const updateMcpServerWithCredentials = async (
  db: AnyDrizzleDatabase,
  id: string,
  patch: Partial<Omit<McpServer, 'id' | 'createdAt'>>,
  credentials?: McpServerCredentials | null,
): Promise<void> => {
  await db.transaction(async (tx) => {
    await updateMcpServer(tx, id, patch)
    if (credentials === null) {
      await deleteMcpServerCredentials(tx, id)
    } else if (credentials) {
      const server = await tx
        .select({ url: mcpServersTable.url })
        .from(mcpServersTable)
        .where(eq(mcpServersTable.id, id))
        .get()
      await setMcpServerCredentials(tx, id, { ...credentials, approvedUrl: server?.url ?? undefined })
    }
  })
}

/** One server row plus its optional on-device credential, for batch creation. */
export type McpServerWithCredential = {
  server: Partial<McpServer> & Pick<McpServer, 'id' | 'name'>
  credential?: McpServerCredentials
}

/**
 * Creates many MCP servers and their optional credentials in a SINGLE
 * transaction, so a JSON import is atomic on the write side — matching the
 * parser's all-or-nothing contract. A failure on any item rolls back every row
 * and secret. Batches the writes inline (not via
 * {@link createMcpServerWithCredentials}, which opens its own transaction).
 */
export const createMcpServersWithCredentials = async (
  db: AnyDrizzleDatabase,
  items: McpServerWithCredential[],
): Promise<void> => {
  await db.transaction(async (tx) => {
    for (const { server, credential } of items) {
      // Credential before the row (matching createMcpServerWithCredentials) so the
      // ordering is consistent and a future non-transactional refactor stays safe.
      if (credential) {
        await setMcpServerCredentials(tx, server.id, { ...credential, approvedUrl: server.url ?? undefined })
      }
      await createMcpServer(tx, server)
    }
  })
}
