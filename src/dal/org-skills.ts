/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { asc } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { orgSkillsTable } from '../db/tables'

/**
 * Drizzle query for the org's skills the app last fetched, by slug. The table is local-only and
 * read-only here: only the org resources sync writes it.
 */
export const getOrgSkills = (db: AnyDrizzleDatabase) =>
  db.select().from(orgSkillsTable).orderBy(asc(orgSkillsTable.name))
