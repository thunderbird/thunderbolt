/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { orgSkillNameMaxLength } from '../../org-skills'
import { asc, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../database'
import { skillsTable } from '../tables'
import type { DrizzleQueryWithPromise, Skill } from './types'

/**
 * Validate a skill slug against the [AgentSkills spec](https://agentskills.io/specification#name-field):
 * 1–64 chars; lowercase a–z, 0–9, hyphens only; no leading/trailing hyphen;
 * no consecutive hyphens.
 *
 * Slugs are stored in the `name` column as bare slugs (no leading `/`). The
 * slash is a chat trigger added at display + parse time only, not part of the
 * data.
 *
 * @returns A human-readable error string when invalid, or `null` when valid.
 */
export const validateSkillName = (slug: string): string | null => {
  if (slug.length === 0) {
    return 'Slug is required.'
  }
  if (slug.length > orgSkillNameMaxLength) {
    return `Slug must be ${orgSkillNameMaxLength} characters or fewer.`
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    return 'Slug may only contain lowercase letters, numbers, and hyphens.'
  }
  if (slug.startsWith('-') || slug.endsWith('-')) {
    return 'Slug cannot start or end with a hyphen.'
  }
  if (slug.includes('--')) {
    return 'Slug cannot contain consecutive hyphens.'
  }
  return null
}

/**
 * Drizzle query for all non-deleted skills, ordered by name.
 * Use with PowerSync's `toCompilableQuery` or `await` for a one-shot read.
 */
export const getAllSkills = (db: AnyDrizzleDatabase) => {
  const query = db.select().from(skillsTable).where(isNull(skillsTable.deletedAt)).orderBy(asc(skillsTable.name))

  return query as typeof query & DrizzleQueryWithPromise<Skill>
}
