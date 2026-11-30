/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgSkillsTable } from '@/db/tables'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { getOrgSkills } from './org-skills'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

describe('getOrgSkills', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(resetTestDatabase)

  it('reads the stored org skills by slug', async () => {
    const row = (name: string) => ({ id: `id-${name}`, name, label: null, description: null, instruction: name })
    await getDb()
      .insert(orgSkillsTable)
      .values([row('zeta'), row('alpha'), row('mid')])
    expect((await getOrgSkills(getDb())).map(({ name }) => name)).toEqual(['alpha', 'mid', 'zeta'])
  })
})
