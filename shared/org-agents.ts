/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Timestamp } from './admin-api'
import { customAgentTypes } from './acp-types'
import type { OrgModelPrices, OrgModelPricesInput } from './org-models'
import type { OrgResourceOrigin } from './org-resources'

/** A sealed agent runs as shipped; an extensible one also takes the member's own enabled skills. */
export const orgAgentCategories = ['sealed', 'extensible'] as const

export type OrgAgentCategory = (typeof orgAgentCategories)[number]

/** Caps on an agent's text and URL, shared by the routes, the registration and the admin form. */
export const orgAgentNameMaxLength = 100
export const orgAgentDescriptionMaxLength = 2000
export const orgAgentUrlMaxLength = 2048

/** Resource types an admin grants to groups. Every other type is open to every member with access. */
export const orgGrantableResourceTypes = ['agent'] as const

export type OrgGrantableResourceType = (typeof orgGrantableResourceTypes)[number]

/**
 * What an agent said about itself when it was saved: the ACP `initialize` reply, plus the modes and
 * models of a `session/new`.
 */
export type OrgAgentCapabilities = {
  protocolVersion: number
  agentInfo: { name: string; title?: string; version?: string } | null
  loadSession: boolean
  /** Whether the agent takes the member's skills over the wire; decides what "extensible" can deliver. */
  skills: boolean
  resume: boolean
  promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean }
  mcpCapabilities: { http: boolean; sse: boolean }
  modes: { id: string; name: string; description?: string }[]
  models: { id: string; name: string }[]
}

/**
 * The agent descriptor kinds an org agent reaches the device as. Admin agents and Haystack pipelines are `managed-acp`, on
 * this backend; only a deployment agent with a URL of its own is `remote-acp`.
 */
export const orgAgentTypes = customAgentTypes

type OrgAgentType = (typeof orgAgentTypes)[number]

/** An org agent as a member's app sees it, in the existing agent descriptor vocabulary. */
export type MemberOrgAgent = {
  id: string
  name: string
  description: string | null
  icon: string | null
  url: string
  category: OrgAgentCategory
  capabilities: OrgAgentCapabilities | null
  type: OrgAgentType
  /** Who provides it: an admin registered it, or the deployment ships it (a Haystack pipeline). */
  origin: OrgResourceOrigin
}

/** What a deployment (Haystack pipeline) agent stores in `org_agent.config`. */
export type OrgDeploymentAgentConfig = {
  pipelineName: string
  pipelineId: string
  supportedContent: { text: boolean; files: boolean }
}

/**
 * A deployment (Haystack pipeline) agent as the admin API shows it. `allowedByEnv` is false while the
 * deployment's `ENABLED_AGENTS` leaves it out, which hides it whatever its switch says.
 */
export type OrgDeploymentAgent = {
  id: string
  name: string
  description: string | null
  enabled: boolean
  allowedByEnv: boolean
}

export type OrgDeploymentAgentsResponse = { items: OrgDeploymentAgent[] }

export type UpdateOrgDeploymentAgentBody = { enabled: boolean }

// Admin API, `/v1/admin/org-agents`

/** A group an agent is granted to, as the admin sends it: a local group, or a SCIM group by its id. */
export type OrgAgentGrantTarget = { localGroupId: string } | { identityConnectionId: string; scimGroupId: string }

/** One group grant of an agent. A SCIM group is keyed by its id; its name is shown, never used as a key. */
export type OrgAgentGrant = {
  id: string
  target:
    | { kind: 'local_group'; groupId: string; name: string }
    | { kind: 'scim_group'; connectionId: string; scimGroupId: string; displayName: string | null }
}

/** An agent the admin registered, with its capabilities snapshot and its grants. */
export type AdminOrgAgent = {
  id: string
  name: string
  description: string | null
  url: string
  category: OrgAgentCategory
  enabled: boolean
  capabilities: OrgAgentCapabilities | null
  capabilitiesProbedAt: Timestamp | null
  grants: OrgAgentGrant[]
  /** Null while no price is set. */
  prices: OrgModelPrices | null
  createdAt: Timestamp
  updatedAt: Timestamp
}

/** Without a name, the agent's own reported title or name is used. `grants` is the full set. */
export type CreateOrgAgentBody = {
  name?: string
  description?: string
  url: string
  category: OrgAgentCategory
  grants: OrgAgentGrantTarget[]
  prices?: OrgModelPricesInput
}

/**
 * At least one key. Groups change by a delta: `addedGroups` are granted, `removedGroups` revoked,
 * and every other grant is left alone, so a save never undoes another admin's change.
 */
export type UpdateOrgAgentBody = Partial<
  Omit<CreateOrgAgentBody, 'name' | 'grants'> & {
    name: string
    enabled: boolean
    addedGroups: OrgAgentGrantTarget[]
    removedGroups: OrgAgentGrantTarget[]
  }
>

/** The agents a local group is granted, for the group's panel. */
export type LocalGroupAgentGrantsQuery = { localGroupId: string }

export type GroupOrgAgentGrant = { grantId: string; agent: { id: string; name: string } }

/** The agents granted to any SCIM group of one connection, in one read for a page of its groups. */
export type ConnectionOrgAgentGrantsQuery = { identityConnectionId: string }

export type ConnectionOrgAgentGrant = GroupOrgAgentGrant & { scimGroupId: string }

/** Why a member may use an agent: every member may use a deployment agent, others come from a group grant. */
export type OrgAgentAccessSource = { kind: 'everyone' } | OrgAgentGrant['target']

export type MemberOrgAgentAccess = {
  agent: { id: string; name: string; origin: OrgResourceOrigin }
  sources: OrgAgentAccessSource[]
}
