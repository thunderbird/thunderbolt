/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { OrgDeploymentAgent, OrgDeploymentAgentsResponse, UpdateOrgDeploymentAgentBody } from '@shared/org-agents'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/** Calls for `admin/deployment-agents`: the deployment's Haystack pipelines and their on/off switches. */
export const createOrgDeploymentAgentsApi = (http: HttpClient, { read }: AdminApiHelpers) => ({
  list: () => read<OrgDeploymentAgentsResponse>(http.get('admin/deployment-agents')),
  update: (id: string, body: UpdateOrgDeploymentAgentBody) =>
    read<OrgDeploymentAgent>(http.patch(`admin/deployment-agents/${segment(id)}`, { json: body })),
})
