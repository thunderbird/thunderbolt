/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Auth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { createAdminRoutes } from '@/identity/admin-macro'
import {
  orgSkillDescriptionMaxLength,
  orgSkillInstructionMaxLength,
  orgSkillLabelMaxLength,
  orgSkillNameMaxLength,
  orgSkillNamePattern,
} from '@shared/org-skills'
import { t } from 'elysia'
import { createOrgSkill, deleteOrgSkill, listOrgSkills, updateOrgSkill } from './skills'

const skillParams = t.Object({ skillId: t.String({ maxLength: 255 }) })
const skillName = t.String({ pattern: orgSkillNamePattern, maxLength: orgSkillNameMaxLength })
/** At least one character that isn't a space, as the skill form requires. */
const skillText = (maxLength: number) => t.String({ pattern: '\\S', maxLength })
const skillLabel = skillText(orgSkillLabelMaxLength)
const skillDescription = skillText(orgSkillDescriptionMaxLength)
const skillInstruction = skillText(orgSkillInstructionMaxLength)

export const createOrgSkillBodySchema = t.Object(
  { name: skillName, label: skillLabel, description: skillDescription, instruction: skillInstruction },
  { additionalProperties: false },
)

export const updateOrgSkillBodySchema = t.Object(
  {
    name: t.Optional(skillName),
    label: t.Optional(skillLabel),
    description: t.Optional(skillDescription),
    instruction: t.Optional(skillInstruction),
    enabled: t.Optional(t.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
)

/** The org's skills, which the built-in agent loads for every member: list, create, change, remove. */
export const createOrgSkillAdminRoutes = (auth: Auth, database: typeof DbType) =>
  createAdminRoutes('org-skill-admin-routes', auth, database)
    .get('/admin/org-skills', async () => ({ items: await listOrgSkills(database) }))
    .post('/admin/org-skills', ({ body, user }) => createOrgSkill(database, { ...body, actorId: user.id }), {
      body: createOrgSkillBodySchema,
    })
    .patch(
      '/admin/org-skills/:skillId',
      ({ params, body, user }) => updateOrgSkill(database, { skillId: params.skillId, patch: body, actorId: user.id }),
      { params: skillParams, body: updateOrgSkillBodySchema },
    )
    .delete(
      '/admin/org-skills/:skillId',
      async ({ params, user, set }) => {
        await deleteOrgSkill(database, { skillId: params.skillId, actorId: user.id })
        set.status = 204
      },
      { params: skillParams },
    )
