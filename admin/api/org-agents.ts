/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { AdminOrgAgent, CreateOrgAgentBody, UpdateOrgAgentBody } from '@shared/org-agents'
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
})
