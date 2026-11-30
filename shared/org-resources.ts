/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
] as const

export type OrgResourceTargetType = (typeof orgResourceTargetTypes)[number]
