/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'
import { ConfirmSkillDelete } from './confirm-skill-delete'
import type { PendingSkillDelete } from './skill-delete'

/**
 * How long a newly shown warning ignores its confirm button. Answering one deletion opens the next in the same place,
 * so without it the second click of a double-click would confirm a deletion the user never read.
 */
export const deleteArmDelayMs = 500

/**
 * The warning Settings shows before deleting a skill, put up for a deletion the agent asked for. Confirming it is the
 * approval; Cancel, Escape and the backdrop deny it. The host keys it per pending entry, so each one re-arms.
 */
export const SkillDeletePrompt = ({ pending }: { pending: PendingSkillDelete }) => {
  const [armed, setArmed] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), deleteArmDelayMs)
    return () => clearTimeout(timer)
  }, [])

  return (
    <ConfirmSkillDelete
      open
      skillName={pending.skill.label}
      // Labels can repeat; the slug says which skill the agent picked.
      slug={pending.skill.name}
      dependentCount={pending.skill.dependents.length}
      confirmDisabled={!armed}
      onConfirm={() => pending.decide('approved')}
      onCancel={() => pending.decide('denied')}
    />
  )
}
