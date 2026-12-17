/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type {
  AdminOrgAgent,
  ConnectionOrgAgentGrant,
  CreateOrgAgentBody,
  GroupOrgAgentGrant,
  MemberOrgAgentAccess,
  UpdateOrgAgentBody,
} from '@shared/org-agents'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/**
 * Calls for `admin/org-agents`: the agents the admin registers and their group grants. Registering,
 * changing the URL and "Check again" probe the agent, and a failed probe refuses the save.
 */
export const createOrgAgentsApi = (http: HttpClient, { read, send }: AdminApiHelpers) => ({
  list: async () => (await read<{ items: AdminOrgAgent[] }>(http.get('admin/org-agents'))).items,
  create: (body: CreateOrgAgentBody) => read<AdminOrgAgent>(http.post('admin/org-agents', { json: body })),
  update: (agentId: string, body: UpdateOrgAgentBody) =>
    read<AdminOrgAgent>(http.patch(`admin/org-agents/${segment(agentId)}`, { json: body })),
  /** "Check again": probe the agent and store its new capabilities. */
  probe: (agentId: string) => read<AdminOrgAgent>(http.post(`admin/org-agents/${segment(agentId)}/probe`)),
  remove: (agentId: string) => send(http.delete(`admin/org-agents/${segment(agentId)}`)),
  /** The agents a local group is granted. */
  listForLocalGroup: async (localGroupId: string) =>
    (
      await read<{ items: GroupOrgAgentGrant[] }>(
        http.get('admin/org-agents/grants', { searchParams: { localGroupId } }),
      )
    ).items,
  /** The agents granted to any SCIM group of a connection, each with its `scimGroupId`. */
  listForConnection: async (identityConnectionId: string) =>
    (
      await read<{ items: ConnectionOrgAgentGrant[] }>(
        http.get('admin/org-agents/grants', { searchParams: { identityConnectionId } }),
      )
    ).items,
  /** The agents every member with access may use before any group: the usable deployment agents. */
  listOpenAccess: async () =>
    (await read<{ items: MemberOrgAgentAccess[] }>(http.get('admin/org-agents/open-access'))).items,
  /** The agents a member may use, and the grants that reach them. */
  listForMember: async (userId: string) =>
    (await read<{ items: MemberOrgAgentAccess[] }>(http.get(`admin/org-agents/member-access/${segment(userId)}`)))
      .items,
})
