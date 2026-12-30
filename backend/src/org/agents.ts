/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType, QueryableDatabase } from '@/db/client'
import { orgAgent, orgProviderConnection } from '@/db/schema'
import { insertAuditEvent } from '@/identity/audit/write'
import { getCurrentOrganizationId } from '@/identity/current-organization'
import type {
  CreateOrgAgentBody,
  MemberOrgAgent,
  OrgAgentCapabilities,
  OrgHaystackEndpoint,
  OrgAgentGrantTarget,
  OrgAgentGrant,
  UpdateOrgAgentBody,
} from '@shared/org-agents'
import { orgAgentNameMaxLength } from '@shared/org-agents'
import type { OrgModelPrices, OrgModelPricesInput } from '@shared/org-models'
import { APIError } from 'better-auth'
import { haystackConfig } from '@/haystack/agents'
import { haystackInitializeResponse } from '@/haystack/acp-server'
import { haystackAgentUrl } from '@/haystack/provider'
import { and, asc, eq, inArray } from 'drizzle-orm'
import {
  grantedResourceIds,
  agentConnectionAvailable,
  liveOrgAgentsWhere,
  liveProviderConnectionJoin,
  type MemberGroups,
} from './access'
import { findConnection, connectionNotFound } from './connections'
import { probeOrgAgent, toOrgAgentCapabilities } from './agent-probe'
import { orgAgentWsUrl } from './agent-ws'
import { changeAgentGrants, listAgentGrants } from './grants'
import { agentPriceTarget, selectAgentsWithPrices, toAgentPrices, writePrices } from './prices'
import { validateOrgUrl } from './url'

/*
 * Registering a server, changing its URL and checking it again probe the agent first, outside the
 * transaction, and a failed probe refuses the save. The write then checks, under the row lock, that
 * the URL it probed is still the agent's, so a stored snapshot is always one that URL gave.
 */

/** An admin agent as the admin API answers with it. */
export type OrgAgentView = {
  id: string
  name: string
  description: string | null
  url: string | null
  haystack: OrgHaystackEndpoint | null
  category: OrgAgentRow['category']
  enabled: boolean
  capabilities: OrgAgentCapabilities | null
  capabilitiesProbedAt: Date | null
  grants: OrgAgentGrant[]
  prices: OrgModelPrices | null
  createdAt: Date
  updatedAt: Date
}

type OrgAgentRow = typeof orgAgent.$inferSelect

/** A 404 `ORG_AGENT_NOT_FOUND`. */
export const agentNotFound = () =>
  new APIError('NOT_FOUND', { message: 'Agent not found', code: 'ORG_AGENT_NOT_FOUND' })

/** Another save changed the agent's URL while this one probed it, or since it was read. */
const agentChanged = () =>
  new APIError('CONFLICT', { message: 'The agent changed while it was checked', code: 'ORG_AGENT_CHANGED' })

const liveAdminAgentWhere = (id: string) => and(eq(orgAgent.id, id), liveOrgAgentsWhere('admin'))

/** A live admin agent, locked for the rest of the transaction when `lock` is set, or a 404. */
const findAdminAgent = async (database: QueryableDatabase, id: string, { lock = false } = {}) => {
  const query = database.select().from(orgAgent).where(liveAdminAgentWhere(id))
  const [row] = lock ? await query.for('update') : await query
  if (!row) {
    throw agentNotFound()
  }
  return row
}

/** Expose the workspace id without its URL or key. */
const pipelineEndpoint = (row: OrgAgentRow) => {
  if (row.url !== null || !row.providerConnectionId) {
    return null
  }
  const { pipelineName, pipelineId, supportedContent } = haystackConfig.parse(row.config)
  return { connectionId: row.providerConnectionId, pipelineName, pipelineId, files: supportedContent.files }
}

/** Lock the selected workspace through the agent write. */
const pipelineFields = async (tx: QueryableDatabase, endpoint: OrgHaystackEndpoint) => {
  const connection = await findConnection(tx, endpoint.connectionId, { forUpdate: true })
  if (connection.origin !== 'admin' || connection.provider !== 'haystack' || !connection.enabled) {
    throw connectionNotFound()
  }
  return {
    providerConnectionId: connection.id,
    config: {
      pipelineName: endpoint.pipelineName.trim(),
      pipelineId: endpoint.pipelineId.trim(),
      supportedContent: { text: true, files: endpoint.files },
    },
  }
}

const toView = (row: OrgAgentRow, grants: OrgAgentGrant[], prices: OrgModelPrices | null): OrgAgentView => ({
  id: row.id,
  name: row.name,
  description: row.description,
  url: row.url,
  haystack: pipelineEndpoint(row),
  category: row.category,
  enabled: row.enabled,
  capabilities: row.capabilities,
  capabilitiesProbedAt: row.capabilitiesProbedAt,
  grants,
  prices,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** The org's live admin agents by name, each with its grants. */
export const listAdminAgents = async (database: QueryableDatabase): Promise<OrgAgentView[]> => {
  const rows = await selectAgentsWithPrices(database)
    .where(liveOrgAgentsWhere('admin'))
    .orderBy(asc(orgAgent.name), asc(orgAgent.id))
  const grants = await listAgentGrants(
    database,
    rows.map(({ agent }) => agent.id),
  )
  return rows.map((row) => toView(row.agent, grants.get(row.agent.id)!, toAgentPrices(row)))
}

/** One live admin agent with its grants, or a 404 `ORG_AGENT_NOT_FOUND`. */
export const getAdminAgent = async (database: QueryableDatabase, id: string): Promise<OrgAgentView> => {
  const [row] = await selectAgentsWithPrices(database).where(liveAdminAgentWhere(id))
  if (!row) {
    throw agentNotFound()
  }
  const grants = await listAgentGrants(database, [id])
  return toView(row.agent, grants.get(id)!, toAgentPrices(row))
}

const validateAgentUrl = (raw: string) => validateOrgUrl(raw, { schemes: ['wss'] })

/** Exact match of two validated URLs: a trailing slash can name another path, so it is an edit. */
const isAgentUrl = (stored: string | null, url: string | null) => stored === url

/** Only the origin goes in the log: a path can carry a token. */
const urlOrigin = (url: string) => new URL(url).origin

/** The name to store: the admin's, else the agent's reported title or name. Blank everywhere is a 400. */
const resolveName = (given: string | undefined, capabilities: OrgAgentCapabilities | null) => {
  const name = [given, capabilities?.agentInfo?.title, capabilities?.agentInfo?.name]
    .map((candidate) => candidate?.trim())
    .find(Boolean)
  if (!name) {
    throw new APIError('BAD_REQUEST', { message: 'Enter a name for the agent', code: 'ORG_AGENT_NAME_REQUIRED' })
  }
  return name.slice(0, orgAgentNameMaxLength)
}

const blankToNull = (value: string | undefined) => value?.trim() || null

/**
 * Register an agent: probe it, then in one transaction insert it and its grants, with an event for
 * each. A failed probe leaves no row and no event.
 */
export const createAdminAgent = async (database: typeof DbType, body: CreateOrgAgentBody, actorId: string) => {
  const pipeline = 'haystack' in body ? body.haystack : null
  const url = 'url' in body ? validateAgentUrl(body.url) : null
  const capabilities = pipeline ? pipelineCapabilities(pipeline) : await probeOrgAgent(url!)
  const name = resolveName(body.name, pipeline ? null : capabilities)
  const id = crypto.randomUUID()
  await database.transaction(async (tx) => {
    const endpoint = pipeline ? await pipelineFields(tx, pipeline) : { url }
    await tx.insert(orgAgent).values({
      id,
      orgId: getCurrentOrganizationId(),
      name,
      description: blankToNull(body.description),
      ...endpoint,
      category: body.category,
      capabilities,
      capabilitiesProbedAt: new Date(),
      origin: 'admin',
      createdBy: actorId,
    })
    await insertAuditEvent(tx, {
      action: 'org_agent.created',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_agent', id },
      metadata: {
        name,
        category: body.category,
        ...(url ? { urlOrigin: urlOrigin(url) } : { connectionId: pipeline?.connectionId }),
      },
    })
    await changeAgentGrants(tx, { agentId: id, added: body.grants, actorId })
    const priceChange =
      'prices' in body && body.prices ? await writePrices(tx, agentPriceTarget(id), body.prices) : null
    if (priceChange) {
      await insertAuditEvent(tx, {
        action: 'org_agent.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_agent', id },
        changes: { prices: priceChange },
      })
    }
  })
  return getAdminAgent(database, id)
}

/** The groups a save adds to and removes from the agent's grants. */
type GrantChanges = { added?: OrgAgentGrantTarget[]; removed?: OrgAgentGrantTarget[] }

/** What a probe of `url` found, at `probedAt`. */
type Snapshot = { url: string | null; capabilities: OrgAgentCapabilities; probedAt: Date }

/** Pipeline capabilities are local to the adapter. */
const pipelineCapabilities = (pipeline: OrgHaystackEndpoint) =>
  toOrgAgentCapabilities(haystackInitializeResponse(pipeline.files), {})

/** A pipeline's snapshot, built without a probe: it has no URL to dial, and its capabilities come from the adapter. */
const pipelineSnapshot = (pipeline: OrgHaystackEndpoint): Snapshot => ({
  url: null,
  capabilities: pipelineCapabilities(pipeline),
  probedAt: new Date(),
})

const takeSnapshot = async (url: string): Promise<Snapshot> => ({
  url,
  capabilities: await probeOrgAgent(url),
  probedAt: new Date(),
})

/** The `.updated` event's field changes and metadata between the locked row and its new values. */
const describeChanges = (row: OrgAgentRow, next: Partial<OrgAgentRow>, snapshot: Snapshot | null) => {
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const key of ['name', 'category', 'enabled', 'providerConnectionId'] as const) {
    if (next[key] !== undefined && next[key] !== row[key]) {
      changes[key] = { from: row[key], to: next[key] }
    }
  }
  const urlChanged = next.url !== undefined && next.url !== row.url
  if (urlChanged && row.url && urlOrigin(row.url) !== urlOrigin(next.url!)) {
    changes.urlOrigin = { from: urlOrigin(row.url), to: urlOrigin(next.url!) }
  }
  if (snapshot) {
    changes.capabilitiesProbedAt = {
      from: row.capabilitiesProbedAt?.toISOString() ?? null,
      to: snapshot.probedAt.toISOString(),
    }
  }
  const descriptionChanged = next.description !== undefined && next.description !== row.description
  const pipelineChanged = next.config !== undefined && !Bun.deepEquals(next.config, row.config)
  const flags = { descriptionChanged, urlChanged, pipelineChanged }
  const metadata = Object.fromEntries(Object.entries(flags).filter(([, changed]) => changed))
  return { changes, metadata, isEmpty: Object.keys(changes).length === 0 && Object.keys(metadata).length === 0 }
}

/**
 * Write an admin agent's new values inside a transaction that first locks the row, so two saves of
 * one agent run one after the other. `build` sees the locked row. A snapshot is written only when
 * the URL it probed is the URL the row ends up with; otherwise another save changed the URL while
 * this one probed, and the save is refused with a 409 `ORG_AGENT_CHANGED`. One `.updated` event for
 * the agent's own fields and prices, none when nothing changed; grants write their own.
 */
const writeAgentUpdate = async (
  database: typeof DbType,
  id: string,
  actorId: string,
  build: (row: OrgAgentRow) => Partial<OrgAgentRow>,
  {
    snapshot = null,
    grants,
    prices,
    pipeline,
  }: {
    pipeline?: OrgHaystackEndpoint
    snapshot?: Snapshot | null
    grants?: GrantChanges
    prices?: OrgModelPricesInput
  } = {},
) => {
  await database.transaction(async (tx) => {
    const row = await findAdminAgent(tx, id, { lock: true })
    const fields = build(row)
    if (snapshot && !isAgentUrl(fields.url ?? row.url, snapshot.url)) {
      throw agentChanged()
    }
    if (pipeline) {
      Object.assign(fields, await pipelineFields(tx, pipeline))
    }
    const next = {
      ...fields,
      ...(snapshot ? { capabilities: snapshot.capabilities, capabilitiesProbedAt: snapshot.probedAt } : {}),
    }
    const { changes, metadata, isEmpty: rowUnchanged } = describeChanges(row, next, snapshot)
    const priceChange = prices ? await writePrices(tx, agentPriceTarget(id), prices) : null
    if (priceChange) {
      changes.prices = priceChange
    }
    if (!rowUnchanged) {
      await tx.update(orgAgent).set(next).where(eq(orgAgent.id, id))
    }
    if (!rowUnchanged || priceChange) {
      await insertAuditEvent(tx, {
        action: 'org_agent.updated',
        outcome: 'success',
        actor: { type: 'user', id: actorId },
        target: { type: 'org_agent', id },
        changes,
        metadata: Object.keys(metadata).length > 0 ? metadata : null,
      })
    }
    if (grants) {
      await changeAgentGrants(tx, { agentId: id, ...grants, actorId })
    }
  })
  return getAdminAgent(database, id)
}

/**
 * Change an admin agent. A URL that differs from the stored one is probed first, and a failed probe
 * keeps the row as it was. Whether the URL is new is decided again under the lock: a URL that became
 * different since the read wasn't probed, so that save is refused with `ORG_AGENT_CHANGED`.
 */
export const updateAdminAgent = async (
  database: typeof DbType,
  id: string,
  body: UpdateOrgAgentBody,
  actorId: string,
) => {
  const current = await findAdminAgent(database, id)
  if (current.url === null ? body.url !== undefined || body.prices !== undefined : body.haystack !== undefined) {
    throw new APIError('BAD_REQUEST', { message: 'Invalid agent endpoint', code: 'ORG_INVALID_REQUEST' })
  }
  const url = body.url === undefined ? undefined : validateAgentUrl(body.url)
  const snapshot = body.haystack
    ? pipelineSnapshot(body.haystack)
    : url !== undefined && !isAgentUrl(current.url, url)
      ? await takeSnapshot(url)
      : null
  const name = body.name === undefined ? undefined : resolveName(body.name, null)
  return writeAgentUpdate(
    database,
    id,
    actorId,
    (row) => {
      const isNewUrl = url !== undefined && !isAgentUrl(row.url, url)
      if (isNewUrl && !snapshot) {
        throw agentChanged()
      }
      return {
        ...(name !== undefined ? { name } : {}),
        ...(body.description !== undefined ? { description: blankToNull(body.description) } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(isNewUrl ? { url } : {}),
      }
    },
    {
      snapshot,
      pipeline: body.haystack,
      grants: { added: body.addedGroups, removed: body.removedGroups },
      prices: body.prices,
    },
  )
}

/**
 * "Check again": probe the agent's URL and store the new snapshot. A failure keeps the old one, and
 * a URL changed while it probed refuses with `ORG_AGENT_CHANGED`.
 */
export const reprobeAdminAgent = async (database: typeof DbType, id: string, actorId: string) => {
  const current = await findAdminAgent(database, id)
  const snapshot = current.url === null ? pipelineSnapshot(pipelineEndpoint(current)!) : await takeSnapshot(current.url)
  return writeAgentUpdate(database, id, actorId, () => ({}), { snapshot })
}

/** Remove an admin agent (soft). Its grants stay and are inert. */
export const removeAdminAgent = async (database: typeof DbType, id: string, actorId: string) =>
  database.transaction(async (tx) => {
    const row = await findAdminAgent(tx, id, { lock: true })
    await tx.update(orgAgent).set({ deletedAt: new Date() }).where(eq(orgAgent.id, id))
    await insertAuditEvent(tx, {
      action: 'org_agent.deleted',
      outcome: 'success',
      actor: { type: 'user', id: actorId },
      target: { type: 'org_agent', id },
      metadata: { name: row.name },
    })
  })

/** Granted agents with a usable endpoint on this backend. */
export const listMemberAgents = async (
  database: QueryableDatabase,
  groups: MemberGroups,
  request: Request,
): Promise<MemberOrgAgent[]> => {
  const grantedIds = await grantedResourceIds(database, groups, 'agent')
  const rows = await database
    .select({ agent: orgAgent })
    .from(orgAgent)
    .leftJoin(orgProviderConnection, liveProviderConnectionJoin())
    .where(
      and(
        liveOrgAgentsWhere('admin'),
        eq(orgAgent.enabled, true),
        agentConnectionAvailable(),
        inArray(orgAgent.id, grantedIds),
      ),
    )
    .orderBy(asc(orgAgent.name), asc(orgAgent.id))
  return rows.map(({ agent: row }) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    category: row.category,
    capabilities: row.capabilities,
    origin: row.origin,
    ...memberAgentEndpoint(row, request),
  }))
}

/** Only the backend socket URL reaches the app. */
const memberAgentEndpoint = (row: OrgAgentRow, request: Request): Pick<MemberOrgAgent, 'url' | 'type'> => ({
  type: 'managed-acp',
  url: row.url === null ? haystackAgentUrl(request, row) : orgAgentWsUrl(request, row.id, row.url),
})
