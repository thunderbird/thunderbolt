/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MemberOrgAgent } from './org-agents'
import type { MemberOrgMcpServer } from './org-connections'
import type { OrgPolicyValues } from './org-policies'
import type { MemberOrgSkill } from './org-skills'

/** Who made an org resource: an admin, or an import of what the deployment ships (its env keys, Haystack pipelines, catalog). */
export const orgResourceOrigins = ['admin', 'deployment'] as const

export type OrgResourceOrigin = (typeof orgResourceOrigins)[number]

/** The audit target types of org resources. A policy's target id is its key. */
export const orgResourceTargetTypes = [
  'org_connection',
  'org_mcp_server',
  'org_model',
  'org_skill',
  'org_agent',
  'org_resource_grant',
  'org_policy',
  'org_branding',
] as const

export type OrgResourceTargetType = (typeof orgResourceTargetTypes)[number]

/** The reply of `GET /v1/org/resources`: what the member may use besides models, which `/config` ships. It never holds a key or a connection URL. */
export type OrgResourcesResponse = {
  policies: OrgPolicyValues
  mcpServers: MemberOrgMcpServer[]
  skills: MemberOrgSkill[]
  agents: MemberOrgAgent[]
}
