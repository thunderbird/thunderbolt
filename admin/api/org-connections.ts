/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type {
  CreateOrgProviderConnectionBody,
  OrgConnectionTestResult,
  OrgProviderConnection,
  RemovedOrgConnection,
  TestOrgProviderConnectionBody,
  UpdateOrgProviderConnectionBody,
} from '@shared/org-connections'
import type { AdminApiHelpers } from './client'

const segment = encodeURIComponent

/** Calls for `admin/org-connections`: the org's provider connections. Keys go in, and only their last 4 come back. */
export const createOrgConnectionsApi = (http: HttpClient, { read, send }: AdminApiHelpers) => ({
  list: () => read<{ items: OrgProviderConnection[] }>(http.get('admin/org-connections')),
  /** Deployment connections an admin removed, which can be added back. */
  listRemoved: () => read<{ items: RemovedOrgConnection[] }>(http.get('admin/org-connections/removed')),
  create: (body: CreateOrgProviderConnectionBody) =>
    read<OrgProviderConnection>(http.post('admin/org-connections', { json: body })),
  update: (id: string, body: UpdateOrgProviderConnectionBody) =>
    read<OrgProviderConnection>(http.patch(`admin/org-connections/${segment(id)}`, { json: body })),
  remove: (id: string) => send(http.delete(`admin/org-connections/${segment(id)}`)),
  /** Check a draft with its typed key, or a saved connection with its stored one. Changes nothing. */
  test: (body: TestOrgProviderConnectionBody) =>
    read<OrgConnectionTestResult>(http.post('admin/org-connections/test', { json: body })),
})
