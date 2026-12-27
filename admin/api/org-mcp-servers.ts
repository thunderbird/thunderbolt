/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type {
  CreateOrgMcpServerBody,
  OrgMcpServer,
  OrgMcpServerTestResult,
  TestOrgMcpServerBody,
  UpdateOrgMcpServerBody,
} from '@shared/org-connections'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/** Calls for `admin/org-mcp-servers`: the org's MCP servers. Keys go in, and only their last 4 come back. */
export const createOrgMcpServersApi = (http: HttpClient, { read, send }: AdminApiHelpers) => ({
  list: () => read<{ items: OrgMcpServer[] }>(http.get('admin/org-mcp-servers')),
  create: (body: CreateOrgMcpServerBody) => read<OrgMcpServer>(http.post('admin/org-mcp-servers', { json: body })),
  update: (id: string, body: UpdateOrgMcpServerBody) =>
    read<OrgMcpServer>(http.patch(`admin/org-mcp-servers/${segment(id)}`, { json: body })),
  remove: (id: string) => send(http.delete(`admin/org-mcp-servers/${segment(id)}`)),
  /** List a server's tools: a draft with its typed key, or a saved server as stored. Changes nothing. */
  test: (body: TestOrgMcpServerBody) =>
    read<OrgMcpServerTestResult>(http.post('admin/org-mcp-servers/test', { json: body })),
})
