/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { defaultSkillOfficeDocx } from '@/defaults/skills'
import { toLibrarySkill, unshadowedOrgSkills } from './org-skills'

const orgRow = (name: string) => ({
  id: `org-${name}`,
  name,
  label: null,
  description: null,
  instruction: `Do ${name}.`,
})

describe('toLibrarySkill', () => {
  it('reads an org row as an enabled, unpinned skill with a blank description for a missing one', () => {
    expect(toLibrarySkill({ ...orgRow('notes'), label: 'Notes' })).toEqual({
      id: 'org-notes',
      name: 'notes',
      label: 'Notes',
      description: '',
      instruction: 'Do notes.',
      enabled: 1,
      pinnedOrder: null,
      deletedAt: null,
      defaultHash: null,
      userId: null,
    })
  })
})

describe('unshadowedOrgSkills', () => {
  const org = ['zeta', 'notes', 'drafts', 'office-docx', 'alpha'].map((name) => toLibrarySkill(orgRow(name)))

  it("drops each org skill whose slug a member's own skill has, enabled, disabled or built in", () => {
    const personal = [
      { ...toLibrarySkill(orgRow('notes')), id: 'mine-1' },
      { ...toLibrarySkill(orgRow('drafts')), id: 'mine-2', enabled: 0 },
      defaultSkillOfficeDocx,
    ]
    expect(unshadowedOrgSkills(personal, org).map(({ name }) => name)).toEqual(['zeta', 'alpha'])
  })

  it("drops each org skill whose display name a member's own skill has, a label-less one included", () => {
    const personal = [
      { ...toLibrarySkill(orgRow('mine')), label: 'Notes' },
      { ...toLibrarySkill(orgRow('daily-brief')), label: null },
    ]
    const labelled = [
      { ...toLibrarySkill(orgRow('team-notes')), label: 'Notes' },
      { ...toLibrarySkill(orgRow('team-brief')), label: 'Daily Brief' },
      { ...toLibrarySkill(orgRow('team-other')), label: 'Notes for the team' },
    ]
    expect(unshadowedOrgSkills(personal, labelled).map(({ name }) => name)).toEqual(['team-other'])
  })

  it('keeps every org skill, in its order, when no slug collides', () => {
    expect(unshadowedOrgSkills([], org)).toEqual(org)
  })
})
