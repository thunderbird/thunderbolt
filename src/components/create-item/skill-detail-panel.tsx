/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Loader2 } from 'lucide-react'
import { useReducer } from 'react'

import { DetailPanel, DetailPanelSurface } from '@/components/detail-panel'
import { isContractSkillId, skillManual } from '@/defaults/skills'
import { ConfirmSkillDelete } from '@/skills/confirm-skill-delete'
import { DiscardCreateDialog } from '@/skills/discard-create-dialog'
import { skillDisplayName } from '@/skills/display'
import { findDependents } from '@/skills/find-dependents'
import { SkillDetail } from '@/skills/skill-detail'
import { SkillForm, type SkillFormValues } from '@/skills/skill-form'
import { handleSkillSaveError, skillSaveFailedMessage } from '@/skills/skill-save'
import { trackSkillEvent } from '@/skills/telemetry'
import { useLibrarySkills } from '@/skills/use-skills'

type SkillDetailState = {
  /** The skill shown: given by the opener, or set once found by slug, so a rename made here keeps showing it. */
  skillId: string | null
  editing: boolean
  isDirty: boolean
  /** Where confirming the discard question goes: back to the read-only view, or out of the panel. */
  discardTo: 'view' | 'close' | null
  isDeleteOpen: boolean
  slugError: string | null
  submitError: string | null
}

type SkillDetailAction =
  | { type: 'FOUND'; skillId: string }
  | { type: 'EDIT' }
  | { type: 'LEAVE_EDIT' }
  | { type: 'DIRTY_CHANGED'; dirty: boolean }
  | { type: 'DISCARD_OPENED'; to: 'view' | 'close' }
  | { type: 'DISCARD_CLOSED' }
  | { type: 'DELETE_OPENED' }
  | { type: 'DELETE_CLOSED' }
  | { type: 'SLUG_CHANGED' }
  | { type: 'SLUG_REJECTED'; message: string }
  | { type: 'SUBMIT_FAILED' }

const initialState: SkillDetailState = {
  skillId: null,
  editing: false,
  isDirty: false,
  discardTo: null,
  isDeleteOpen: false,
  slugError: null,
  submitError: null,
}

/** The panel's mode (read-only or editing), its dialogs, and its save errors. */
const skillDetailReducer = (state: SkillDetailState, action: SkillDetailAction): SkillDetailState => {
  switch (action.type) {
    case 'FOUND':
      return { ...state, skillId: action.skillId }
    case 'EDIT':
      return { ...state, editing: true }
    case 'LEAVE_EDIT':
      return { ...initialState, skillId: state.skillId }
    case 'DIRTY_CHANGED':
      return { ...state, isDirty: action.dirty }
    case 'DISCARD_OPENED':
      return { ...state, discardTo: action.to }
    case 'DISCARD_CLOSED':
      return { ...state, discardTo: null }
    case 'DELETE_OPENED':
      return { ...state, isDeleteOpen: true }
    case 'DELETE_CLOSED':
      return { ...state, isDeleteOpen: false }
    case 'SLUG_CHANGED':
      return { ...state, slugError: null }
    case 'SLUG_REJECTED':
      return { ...state, slugError: action.message, submitError: null }
    case 'SUBMIT_FAILED':
      return { ...state, submitError: skillSaveFailedMessage }
  }
}

type SkillDetailPanelProps = {
  open: boolean
  onClose: () => void
  onCloseComplete: () => void
  skillName: string
  /** The skill's id when the opener knows it (the agent's tools do), so a stale cached row with the same slug is never
   * chosen; without it the panel finds the skill by slug once the library is fresh. */
  skillId?: string
  /** Reports whether the panel holds unsaved edits, so a skill the agent opens next waits rather than replace them. */
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * A saved skill over the current screen, as the Skills screen shows it: read-only, with Edit and Delete in the ⋯ menu
 * and the X to close. The chat opens it after the agent creates, updates or shows a skill, so the user can review the
 * result and change or remove it themselves; what they do here goes straight to the library, as in Settings.
 */
export const SkillDetailPanel = ({
  open,
  onClose,
  onCloseComplete,
  skillName,
  skillId,
  onDirtyChange,
}: SkillDetailPanelProps) => {
  const { t } = useLingui()
  const { skills, isLoading, isFetching, updateSkill, softDeleteSkill } = useLibrarySkills()
  const [state, dispatch] = useReducer(skillDetailReducer, skillId, (id) => ({ ...initialState, skillId: id ?? null }))
  const skill = state.skillId
    ? skills.find(({ id }) => id === state.skillId)
    : skills.find(({ name }) => name === skillName)
  // Latch only on a fresh library: a cached row may hold this slug from before a rename.
  if (skill && state.skillId === null && !isFetching) {
    dispatch({ type: 'FOUND', skillId: skill.id })
  }

  const markDirty = (dirty: boolean) => {
    dispatch({ type: 'DIRTY_CHANGED', dirty })
    onDirtyChange?.(dirty)
  }

  const leaveEditNow = () => {
    dispatch({ type: 'LEAVE_EDIT' })
    onDirtyChange?.(false)
  }

  const close = () => {
    if (state.editing && state.isDirty) {
      dispatch({ type: 'DISCARD_OPENED', to: 'close' })
      return
    }
    onClose()
  }

  const leaveEdit = () => {
    if (state.isDirty) {
      dispatch({ type: 'DISCARD_OPENED', to: 'view' })
      return
    }
    leaveEditNow()
  }

  const confirmDiscard = () => {
    if (state.discardTo === 'close') {
      onClose()
      return
    }
    leaveEditNow()
  }

  const renderBody = () => {
    if (!skill) {
      return (
        <DetailPanel title={t`Skill`} onClose={onClose}>
          {isLoading || isFetching ? (
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="size-[var(--icon-size-default)] animate-spin text-muted-foreground" />
            </div>
          ) : (
            <p className="text-[length:var(--font-size-body)] text-muted-foreground">
              <Trans>This skill is no longer in your library.</Trans>
            </p>
          )}
        </DetailPanel>
      )
    }

    if (!state.editing) {
      return (
        <SkillDetail
          name={skillDisplayName(skill)}
          description={skill.description}
          instruction={skill.instruction}
          manual={skillManual(skill.id)}
          readOnly={isContractSkillId(skill.id) ? 'built-in' : false}
          onEdit={() => dispatch({ type: 'EDIT' })}
          onDelete={() => dispatch({ type: 'DELETE_OPENED' })}
          onClose={close}
        />
      )
    }

    const handleSave = async (_edited: SkillFormValues, changed: Partial<SkillFormValues>) => {
      try {
        await updateSkill({ id: skill.id, patch: changed })
        trackSkillEvent('skill_edited', { renamed: changed.name !== undefined })
        leaveEditNow()
      } catch (error) {
        handleSkillSaveError(error, {
          onSlugRejected: (message) => dispatch({ type: 'SLUG_REJECTED', message }),
          onFailed: () => dispatch({ type: 'SUBMIT_FAILED' }),
        })
      }
    }

    return (
      <DetailPanel title={t`Edit Skill`} onClose={close}>
        <SkillForm
          key={`edit:${skill.id}`}
          mode="edit"
          initialValues={{
            name: skill.name,
            label: skillDisplayName(skill),
            description: skill.description,
            instruction: skill.instruction,
          }}
          onCancel={leaveEdit}
          onSubmit={handleSave}
          onDirtyChange={markDirty}
          onSlugChange={() => dispatch({ type: 'SLUG_CHANGED' })}
          slugError={state.slugError}
          submitError={state.submitError}
        />
      </DetailPanel>
    )
  }

  const handleDelete = async (id: string) => {
    dispatch({ type: 'DELETE_CLOSED' })
    onClose()
    await softDeleteSkill(id)
    trackSkillEvent('skill_deleted', {})
  }

  return (
    <>
      <DetailPanelSurface open={open} onClose={close} onCloseComplete={onCloseComplete} topInset>
        {renderBody()}
      </DetailPanelSurface>
      {skill && (
        <ConfirmSkillDelete
          open={state.isDeleteOpen}
          skillName={skillDisplayName(skill)}
          dependentCount={findDependents(skill.name, skills).length}
          onConfirm={() => {
            handleDelete(skill.id).catch((error: unknown) => console.error('Failed to delete skill', error))
          }}
          onCancel={() => dispatch({ type: 'DELETE_CLOSED' })}
        />
      )}
      <DiscardCreateDialog
        open={state.discardTo !== null}
        onOpenChange={(nextOpen) => !nextOpen && dispatch({ type: 'DISCARD_CLOSED' })}
        title={t`Leave without saving?`}
        description={t`Your changes won't be saved.`}
        onConfirm={confirmDiscard}
      />
    </>
  )
}
