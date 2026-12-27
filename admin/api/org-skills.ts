/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { HttpClient } from '@/lib/http'
import type { CreateOrgSkillBody, OrgSkill, UpdateOrgSkillBody } from '@shared/org-skills'
import { segment, type AdminApiHelpers } from './client'

/** Calls for `admin/org-skills`: the skills the built-in agent loads for every member. */
export const createOrgSkillsApi = (http: HttpClient, { read, send }: AdminApiHelpers) => ({
  /** Every live skill, by slug; the list is small, so it has no pages. */
  list: async () => (await read<{ items: OrgSkill[] }>(http.get('admin/org-skills'))).items,
  create: (body: CreateOrgSkillBody) => read<OrgSkill>(http.post('admin/org-skills', { json: body })),
  update: (skillId: string, body: UpdateOrgSkillBody) =>
    read<OrgSkill>(http.patch(`admin/org-skills/${segment(skillId)}`, { json: body })),
  remove: (skillId: string) => send(http.delete(`admin/org-skills/${segment(skillId)}`)),
})
