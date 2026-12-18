/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getDb } from '@/db/database'
import { orgPoliciesTable } from '@/db/tables'
import { orgPolicyDefaults } from '@shared/org-policies'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { getOrgPolicies } from './org-policies'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from './test-utils'

describe('getOrgPolicies', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    await resetTestDatabase()
  })

  it('reads an empty table as every default', async () => {
    expect(await getOrgPolicies(getDb())).toEqual(orgPolicyDefaults)
  })

  it('reads a stored override, and an unparsable row as its default', async () => {
    await getDb()
      .insert(orgPoliciesTable)
      .values([
        { id: 'builtin_agent_allowed', value: 'false' },
        { id: 'personal_agents_allowed', value: 'maybe' },
      ])
    expect(await getOrgPolicies(getDb())).toEqual({ ...orgPolicyDefaults, builtin_agent_allowed: false })
  })
})
