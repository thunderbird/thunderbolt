/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Timestamp } from './admin-api'

/** An org skill's slug, as the AgentSkills spec (and `validateSkillName`) has it: lowercase words joined by single hyphens. */
export const orgSkillNamePattern = '^[a-z0-9]+(-[a-z0-9]+)*$'

export const orgSkillNameMaxLength = 64

/** Caps on a skill's text, so one skill cannot bloat every member's prompt and sync. */
export const orgSkillLabelMaxLength = 100
export const orgSkillDescriptionMaxLength = 1000
export const orgSkillInstructionMaxLength = 20000

/** An org skill as a member's app sees it. `name` is the slash slug. */
export type MemberOrgSkill = {
  id: string
  name: string
  label: string | null
  description: string | null
  instruction: string
}

/** An org skill as the admin screens see it. */
export type OrgSkill = {
  id: string
  name: string
  label: string
  description: string
  instruction: string
  enabled: boolean
  createdAt: Timestamp
  updatedAt: Timestamp
}

export type CreateOrgSkillBody = { name: string; label: string; description: string; instruction: string }

export type UpdateOrgSkillBody = Partial<CreateOrgSkillBody & { enabled: boolean }>
