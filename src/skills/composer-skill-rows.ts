/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isBuiltInAgent } from '@/defaults/agents'
import type { Agent } from '@/types/acp'

/**
 * The skill rows the composer offers `agent`: the built-in agent gets the member's own plus the
 * org's, any other agent the member's own. The caller drops the org rows a member's slug or name shadows.
 */
export const composerSkillRows = <T>({
  agent,
  personalSkills,
  orgSkills = [],
}: {
  agent: Agent
  personalSkills: T[]
  orgSkills?: T[]
}): T[] => (isBuiltInAgent(agent) ? [...personalSkills, ...orgSkills] : personalSkills)
