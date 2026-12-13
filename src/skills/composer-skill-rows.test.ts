/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { builtInAgent } from '@/defaults/agents'
import type { Agent } from '@/types/acp'
import { composerSkillRows } from './composer-skill-rows'

describe('composerSkillRows', () => {
  const personalSkills = ['mine-a', 'mine-b']
  const orgSkills = ['org-a']

  it("gives the built-in agent the member's own rows, then the org's", () => {
    expect(composerSkillRows({ agent: builtInAgent, personalSkills, orgSkills })).toEqual(['mine-a', 'mine-b', 'org-a'])
    expect(composerSkillRows({ agent: builtInAgent, personalSkills })).toEqual(personalSkills)
  })

  it("gives any other agent the member's own rows only", () => {
    for (const type of ['remote-acp', 'managed-acp', 'managed-http'] as const) {
      const agent: Agent = { ...builtInAgent, id: `agent-${type}`, type }
      expect(composerSkillRows({ agent, personalSkills, orgSkills })).toBe(personalSkills)
    }
  })
})
