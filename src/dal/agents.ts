/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, asc, eq, isNull } from 'drizzle-orm'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useDatabase } from '@/contexts'
import { useAppName } from '@/lib/branding-selectors'
import { disposeAdapter } from '@/acp/adapter-cache'
import { useBuiltInAgentIncluded } from '@/org/agent-policies'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { agentsSecretsTable, agentsSystemTable, agentsTable, orgAgentsTable } from '../db/tables'
import { builtInAgent } from '../defaults/agents'
import { nowIso } from '../lib/utils'
import type { Agent } from '@/types/acp'
import { customAgentTypes, type CustomAgentType } from '@shared/acp-types'
import { clearAcpSessionIdsForAgent } from './chat-threads'
import { getAllOrgAgents, isAdminOrgAgent, isOrgAgent, orgRowToAgent, useOrgAgents } from './org-agents'

/** Shape persisted in the local-only `agents_secrets` table. */
export type AgentSecrets = {
  apiKey: string | null
  authMethod: string | null
}

/** Row shape returned by the synced `agents` table query. Columns mirror the
 *  table; `isSystem` is always 0 for custom agents — built-ins and system
 *  agents are NOT rows in this table. */
type AgentCustomRow = typeof agentsTable.$inferSelect
type AgentSystemRow = typeof agentsSystemTable.$inferSelect

/**
 * Lift a synced custom row into the unified `Agent` shape used by UI/chat.
 * `type` syncs in plaintext, so a server could rewrite it to a kind that routes
 * the chat somewhere else (a `managed-http` agent posts its history to the
 * backend). Anything outside `customAgentTypes` is clamped to `remote-acp`.
 */
export const customRowToAgent = (row: AgentCustomRow): Agent => ({
  id: row.id,
  name: row.name,
  type: (customAgentTypes as readonly string[]).includes(row.type) ? row.type : 'remote-acp',
  transport: row.transport,
  url: row.url,
  description: row.description,
  icon: row.icon,
  isSystem: 0,
  enabled: row.enabled === 1 ? 1 : 0,
  deletedAt: row.deletedAt,
  userId: row.userId,
})

/** Lift a local-only system row into the unified `Agent` shape. */
export const systemRowToAgent = (row: AgentSystemRow): Agent => ({
  id: row.id,
  name: row.name,
  type: row.type,
  transport: row.transport,
  url: row.url,
  description: row.description,
  icon: row.icon,
  isSystem: 1,
  enabled: 1,
  deletedAt: null,
  userId: null,
})

/** Query for all non-deleted custom agents (synced via PowerSync), alpha by name. */
export const getAllAgents = (db: AnyDrizzleDatabase) =>
  db.select().from(agentsTable).where(isNull(agentsTable.deletedAt)).orderBy(asc(agentsTable.name))

/** Query for all local-only system agents, alpha by name. */
export const getAllSystemAgents = (db: AnyDrizzleDatabase) =>
  db.select().from(agentsSystemTable).orderBy(asc(agentsSystemTable.name))

/** Live hook for custom (synced) agents. Returns `Agent[]` in visual order. */
export const useAgents = (): Agent[] => {
  const db = useDatabase()
  const { data = [] } = useQuery({
    queryKey: ['agents'],
    query: toCompilableQuery(getAllAgents(db)),
  })
  return data.map(customRowToAgent)
}

/** Live hook for local-only system agents (hydrated by `refreshSystemAgents`). */
export const useSystemAgents = (): Agent[] => {
  const db = useDatabase()
  const { data = [] } = useQuery({
    queryKey: ['agents-system'],
    query: toCompilableQuery(getAllSystemAgents(db)),
  })
  return data.map(systemRowToAgent)
}

/** Visual-order composer: built-in first, then system (alpha), then the org's (alpha), then
 *  customs (alpha). Extracted from `useAllAgents` so the ordering rule is unit-testable without
 *  spinning up PowerSync + React. The DB queries already return rows sorted alpha by name, so this
 *  just concatenates them in the canonical order.
 *
 *  `includeBuiltIn` defaults to true; deployments that ship only their own agents
 *  (server config `disableBuiltInAgent`) pass `false` to omit it entirely — it is
 *  dropped from the list, not merely disabled. */
export const composeAllAgents = (
  systemAgents: Agent[],
  customAgents: Agent[],
  options: { includeBuiltIn?: boolean; orgAgents?: Agent[] } = {},
): Agent[] => [
  ...(options.includeBuiltIn === false ? [] : [builtInAgent]),
  ...systemAgents,
  ...(options.orgAgents ?? []),
  ...customAgents,
]

/** Load the combined agent list once, in the same order as {@link useAllAgents},
 *  for code that cannot use the live hook, such as the discovery bootstrap effect
 *  re-resolving unstarted chats when the discovered default goes away. */
export const loadAllAgents = async (
  db: AnyDrizzleDatabase,
  options: { includeBuiltIn?: boolean } = {},
): Promise<Agent[]> => {
  const [systemRows, orgRows, customRows] = await Promise.all([
    getAllSystemAgents(db),
    getAllOrgAgents(db),
    getAllAgents(db),
  ])
  return composeAllAgents(systemRows.map(systemRowToAgent), customRows.map(customRowToAgent), {
    ...options,
    orgAgents: orgRows.map(orgRowToAgent),
  })
}

/** Combined list hook: built-in first (unless the deployment or the org leaves it out), then
 *  system (alpha), then the org's (alpha), then customs (alpha). Matches the Settings/Agents visual order. */
export const useAllAgents = (): Agent[] => {
  const includeBuiltIn = useBuiltInAgentIncluded()
  // `builtInAgent.name` reads the app name live, so the same object stays current
  // wherever it is held (the chat store keeps the selected agent by reference;
  // a copy with the name baked in would go stale there). The value is unused:
  // subscribing re-renders every agent list when `/config` renames the app.
  useAppName()
  return composeAllAgents(useSystemAgents(), useAgents(), { includeBuiltIn, orgAgents: useOrgAgents() })
}

/**
 * Whether the client may still connect to `agent` or send it a prompt. An open
 * chat keeps the agent object it picked, so disabling or deleting the agent,
 * here or on another device, never reaches that object: this rereads the row
 * instead. A custom agent must be enabled and not soft-deleted, a system agent
 * must still be listed by discovery, and an org agent by the org's last
 * answer. The built-in agent has no row.
 *
 * An admin's agent is reached only through the backend's org agent route, as `managed-acp`. A copy
 * stored as anything else carries the agent's real URL, so it stays unavailable until the next refresh
 * replaces it; promoting its type would send the member's bearer to that URL.
 */
export const isAgentActive = async (db: AnyDrizzleDatabase, agent: Agent): Promise<boolean> => {
  if (agent.type === 'built-in') {
    return true
  }
  if (isAdminOrgAgent(agent) && agent.type !== 'managed-acp') {
    return false
  }
  if (isOrgAgent(agent)) {
    const orgRow = await db
      .select({ id: orgAgentsTable.id })
      .from(orgAgentsTable)
      .where(eq(orgAgentsTable.id, agent.id))
      .get()
    return orgRow !== undefined
  }
  const row =
    agent.isSystem === 1
      ? await db
          .select({ id: agentsSystemTable.id })
          .from(agentsSystemTable)
          .where(eq(agentsSystemTable.id, agent.id))
          .get()
      : await db
          .select({ id: agentsTable.id })
          .from(agentsTable)
          .where(and(eq(agentsTable.id, agent.id), eq(agentsTable.enabled, 1), isNull(agentsTable.deletedAt)))
          .get()
  return row !== undefined
}

/** Wire transports a user-creatable custom agent can use: a `ws(s)://` endpoint,
 *  or an iroh P2P bridge dialed by the NodeId/ticket held in `url`. */
export type CustomAgentTransport = 'websocket' | 'iroh'

/** Fields accepted by `createAgent`. `id` is caller-generated (uuid). */
export type CreateAgentInput = {
  id: string
  name: string
  type: CustomAgentType
  transport: CustomAgentTransport
  url: string
  description?: string | null
  icon?: string | null
  enabled?: 0 | 1
  userId: string | null
}

/** Insert a new custom agent into the synced table.
 *  Local agents have no owner until sync stamps the authenticated user, like other local-first rows. */
export const createAgent = async (db: AnyDrizzleDatabase, data: CreateAgentInput): Promise<void> => {
  await db.insert(agentsTable).values({
    id: data.id,
    name: data.name,
    type: data.type,
    transport: data.transport,
    url: data.url,
    description: data.description ?? null,
    icon: data.icon ?? null,
    enabled: data.enabled ?? 1,
    userId: data.userId,
  })
}

/** Fields patchable via `updateAgent`. `id`/`userId`/`deletedAt` are managed
 *  internally — callers cannot rewrite them through this entry point. */
export type UpdateAgentPatch = Partial<
  Pick<CreateAgentInput, 'name' | 'type' | 'transport' | 'url' | 'description' | 'icon' | 'enabled'>
>

/** Patch fields whose change invalidates a warm ACP connection — the wire
 *  identity (endpoint + transport + agent type). Editing any of these means the
 *  next chat must reconnect, so the cached adapter is disposed. */
const connectionInvalidatingFields = ['url', 'transport', 'type'] as const satisfies ReadonlyArray<
  keyof UpdateAgentPatch
>

/** Patch an existing custom agent. Built-in and system agents are not editable
 *  through the DAL — built-in lives in code, system rows live in the local-only
 *  `agents_system` table which `updateAgent` never touches.
 *
 *  Editing the wire identity (url/transport/type) disposes the agent's warm ACP
 *  connection so the next chat reconnects against the new endpoint. Disabling
 *  the agent disposes it too, ending any reply still streaming from it.
 *
 *  Returns whether the persisted wire identity changed so callers can refresh
 *  any active in-memory chat sessions for the agent. */
export const updateAgent = async (db: AnyDrizzleDatabase, id: string, patch: UpdateAgentPatch): Promise<boolean> => {
  if (id === builtInAgent.id) {
    throw new Error(`updateAgent: refusing to edit built-in agent "${id}"`)
  }
  if (Object.keys(patch).length === 0) {
    return false
  }
  const patchTouchesWire = connectionInvalidatingFields.some((field) => patch[field] !== undefined)
  if (!patchTouchesWire) {
    await db
      .update(agentsTable)
      .set(patch)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
    if (patch.enabled === 0) {
      await disposeAdapter(id)
    }
    return false
  }

  const invalidatesConnection = await db.transaction(async (tx) => {
    const existing = await tx
      .select({ type: agentsTable.type, transport: agentsTable.transport, url: agentsTable.url })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .get()
    const wireIdentityChanged =
      existing !== undefined &&
      connectionInvalidatingFields.some((field) => patch[field] !== undefined && patch[field] !== existing[field])

    await tx
      .update(agentsTable)
      .set(patch)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))

    if (wireIdentityChanged) {
      await clearAcpSessionIdsForAgent(tx, id)
    }

    return wireIdentityChanged
  })

  if (invalidatesConnection || patch.enabled === 0) {
    await disposeAdapter(id)
  }

  return invalidatesConnection
}

/** Soft delete a custom agent. Never hard-delete — sets `deletedAt` and lets
 *  PowerSync replicate the tombstone. Built-ins/system rows are not in this
 *  table and cannot be removed. Disposes the agent's warm ACP connection so a
 *  deleted agent leaves no live transport behind. */
export const deleteAgent = async (db: AnyDrizzleDatabase, id: string): Promise<void> => {
  if (id === builtInAgent.id) {
    throw new Error(`deleteAgent: refusing to delete built-in agent "${id}"`)
  }
  await db
    .update(agentsTable)
    .set({ deletedAt: nowIso() })
    .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))

  await disposeAdapter(id)
}

/** Read credentials for an agent from the local-only secrets table.
 *  Returns `null` when no row exists for `id`. */
export const getAgentSecrets = async (db: AnyDrizzleDatabase, id: string): Promise<AgentSecrets | null> => {
  const row = await db.select().from(agentsSecretsTable).where(eq(agentsSecretsTable.agentId, id)).get()
  if (!row) {
    return null
  }
  return { apiKey: row.apiKey, authMethod: row.authMethod }
}

/** Upsert credentials for an agent.
 *
 *  PowerSync exposes local-only tables as SQLite views, which don't support
 *  `INSERT ... ON CONFLICT DO UPDATE`. Emulate UPSERT with SELECT-then-INSERT/UPDATE,
 *  same pattern as `models_secrets` / `integrations_secrets`. */
export const setAgentSecrets = async (
  db: AnyDrizzleDatabase,
  id: string,
  secrets: Partial<AgentSecrets>,
): Promise<void> => {
  const existing = await db.select().from(agentsSecretsTable).where(eq(agentsSecretsTable.agentId, id)).get()

  if (existing) {
    const patch: Partial<AgentSecrets> = {}
    if (secrets.apiKey !== undefined) {
      patch.apiKey = secrets.apiKey
    }
    if (secrets.authMethod !== undefined) {
      patch.authMethod = secrets.authMethod
    }
    if (Object.keys(patch).length === 0) {
      return
    }
    await db.update(agentsSecretsTable).set(patch).where(eq(agentsSecretsTable.agentId, id))
    return
  }

  await db.insert(agentsSecretsTable).values({
    agentId: id,
    apiKey: secrets.apiKey ?? null,
    authMethod: secrets.authMethod ?? null,
  })
}
