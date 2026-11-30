/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { orgSkillsTable } from '@/db/tables'
import type { Skill } from '@/types'
import { skillDisplayName } from './display'

type OrgSkillRow = typeof orgSkillsTable.$inferSelect

/** An org skill as a skill row the member surfaces read: always enabled, never pinned, owned by no one. */
export const toLibrarySkill = (row: OrgSkillRow): Skill => ({
  id: row.id,
  name: row.name,
  label: row.label,
  description: row.description ?? '',
  instruction: row.instruction,
  enabled: 1,
  pinnedOrder: null,
  deletedAt: null,
  defaultHash: null,
  userId: null,
})

/**
 * The org skills whose slug and display name none of the member's own skills has. A member's skill,
 * even a disabled or built-in one, keeps both: appending these to `personal` never adds a slug, or
 * an exact display name, the member's own skills hold. Two org skills can still share a name (its
 * `/Name` token then resolves to neither), and a longer org name can win a token's longest match, as
 * between two of the member's own skills.
 */
export const unshadowedOrgSkills = <T extends Pick<Skill, 'name' | 'label'>>(
  personal: readonly T[],
  org: readonly T[],
): T[] => {
  const slugs = new Set(personal.map(({ name }) => name))
  const displayNames = new Set(personal.map(skillDisplayName))
  return org.filter((skill) => !slugs.has(skill.name) && !displayNames.has(skillDisplayName(skill)))
}
