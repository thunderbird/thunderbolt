/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { OrgPolicyValues } from '@shared/org-policies'
import type { AdminApiHelpers } from './client'

/** Calls for `admin/policies`: the org's policies, which hide member UI. */
export const createOrgPoliciesApi = (http: HttpClient, { read }: AdminApiHelpers) => ({
  get: () => read<OrgPolicyValues>(http.get('admin/policies')),
  /** Change one or more policies; answers with all of them as they now read. */
  update: (body: Partial<OrgPolicyValues>) => read<OrgPolicyValues>(http.patch('admin/policies', { json: body })),
})
