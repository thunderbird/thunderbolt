/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { i18n } from '@lingui/core'
import { useState } from 'react'
import { SkillForm, type SkillFormValues } from '@/skills/skill-form'
import {
  orgSkillDescriptionMaxLength,
  orgSkillInstructionMaxLength,
  orgSkillLabelMaxLength,
  orgSkillNameMaxLength,
  type OrgSkill,
} from '@shared/org-skills'
import { AdminApiError } from '../../api/client'
import { getAdminErrorMessage } from '../../api/error-messages'

/** Refusals of the slug itself, shown under the slug field rather than beside Save. */
const slugErrorCodes = new Set(['ORG_SKILL_NAME_TAKEN', 'ORG_SKILL_NAME_RESERVED'])

/** The server's limits, so a field stops taking text where the save would be refused. */
const maxLengths = {
  name: orgSkillNameMaxLength,
  label: orgSkillLabelMaxLength,
  description: orgSkillDescriptionMaxLength,
  instruction: orgSkillInstructionMaxLength,
}

/** Where a refused save shows: under the slug, or beside Save for anything else, a reserved name included. */
const errorPlace = (error: unknown) =>
  error instanceof AdminApiError && slugErrorCodes.has(error.code) && error.field !== 'label' ? 'slug' : 'submit'

/**
 * The create or edit form of an org skill: the member skill form, with the server's refusals on it.
 * A save sends only what changed since the form opened, so a refetch while it is open moves nothing.
 */
export const OrgSkillEditor = ({
  skill,
  onSave,
  onClose,
  onSaved,
  onDirtyChange,
}: {
  skill?: OrgSkill
  /** Throws the API's error, which the form shows. */
  onSave: (values: SkillFormValues, opened?: OrgSkill) => Promise<void>
  onClose: () => void
  onSaved: () => void
  onDirtyChange: (dirty: boolean) => void
}) => {
  const [opened] = useState(skill)
  const [error, setError] = useState<{ place: 'slug' | 'submit'; message: string } | null>(null)

  const save = async (values: SkillFormValues) => {
    setError(null)
    try {
      await onSave(values, opened)
    } catch (caught) {
      setError({ place: errorPlace(caught), message: i18n._(getAdminErrorMessage(caught)) })
      return
    }
    onSaved()
  }

  return (
    <SkillForm
      mode={opened ? 'edit' : 'create'}
      initialValues={opened}
      onCancel={onClose}
      onSubmit={save}
      onDirtyChange={onDirtyChange}
      slugError={error?.place === 'slug' ? error.message : null}
      submitError={error?.place === 'submit' ? error.message : null}
      onSlugChange={() => setError((current) => (current?.place === 'slug' ? null : current))}
      maxLengths={maxLengths}
    />
  )
}
