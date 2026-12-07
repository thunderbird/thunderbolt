/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useReducer } from 'react'
import { DetailPanel } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import { panelFieldSurfaceClass } from '@/components/ui/modal-styles'
import { cn } from '@/lib/utils'
import { PageFallback } from '@/loading'
import { ConfirmSkillDelete } from './confirm-skill-delete'
import { DiscardCreateDialog } from './discard-create-dialog'
import { skillDisplayName } from './display'
import { findDependents } from './find-dependents'
import { SkillForm, type SkillFormValues } from './skill-form'
import { handleSkillSaveError, skillSaveFailedMessage } from './skill-save'
import { trackSkillEvent } from './telemetry'
import { useLibrarySkills } from './use-skills'

type SkillViewState = {
  /** Set once the skill is found by name, so a rename made here keeps showing the same skill. */
  skillId: string | null
  editing: boolean
  isDirty: boolean
  /** Where confirming the discard question goes: back to the read-only view, or out of the panel. */
  discardTo: 'view' | 'close' | null
  isDeleteOpen: boolean
  slugError: string | null
  submitError: string | null
}

type SkillViewAction =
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

const initialState: SkillViewState = {
  skillId: null,
  editing: false,
  isDirty: false,
  discardTo: null,
  isDeleteOpen: false,
  slugError: null,
  submitError: null,
}

/** The viewed skill's mode (read-only or editing), its dialogs, and its save errors. */
const skillViewReducer = (state: SkillViewState, action: SkillViewAction): SkillViewState => {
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

/**
 * A skill opened from the agent's get_skill or view_skill call, in the same form Settings uses. It starts read-only with
 * Cancel, Edit and Delete; Edit makes it editable with Cancel and Save, and Delete asks the question Settings asks.
 * The user acts directly here, as in Settings: nothing goes through the agent.
 */
export const SkillViewPanel = ({ skillName, onClose }: { skillName: string; onClose: () => void }) => {
  const { t } = useLingui()
  const { skills, isLoading, updateSkill, softDeleteSkill } = useLibrarySkills()
  const [state, dispatch] = useReducer(skillViewReducer, initialState)
  const skill = state.skillId
    ? skills.find(({ id }) => id === state.skillId)
    : skills.find(({ name }) => name === skillName)
  if (skill && state.skillId === null) {
    dispatch({ type: 'FOUND', skillId: skill.id })
  }

  if (!skill) {
    return (
      <div className={cn('h-full bg-sidebar', panelFieldSurfaceClass)}>
        <DetailPanel title={t`Skill`} onClose={onClose}>
          {isLoading ? (
            <PageFallback />
          ) : (
            <p className="text-[length:var(--font-size-body)] text-muted-foreground">
              <Trans>This skill is no longer in your library.</Trans>
            </p>
          )}
        </DetailPanel>
      </div>
    )
  }

  const values: SkillFormValues = {
    name: skill.name,
    label: skillDisplayName(skill),
    description: skill.description,
    instruction: skill.instruction,
  }

  const leaveEdit = () => {
    if (state.isDirty) {
      dispatch({ type: 'DISCARD_OPENED', to: 'view' })
      return
    }
    dispatch({ type: 'LEAVE_EDIT' })
  }

  const close = () => {
    if (state.editing && state.isDirty) {
      dispatch({ type: 'DISCARD_OPENED', to: 'close' })
      return
    }
    onClose()
  }

  const confirmDiscard = () => {
    if (state.discardTo === 'close') {
      onClose()
      return
    }
    dispatch({ type: 'LEAVE_EDIT' })
  }

  const handleSave = async (edited: SkillFormValues) => {
    try {
      await updateSkill({ id: skill.id, patch: edited })
      trackSkillEvent('skill_edited', { renamed: edited.name !== skill.name })
      dispatch({ type: 'LEAVE_EDIT' })
    } catch (error) {
      handleSkillSaveError(error, {
        onSlugRejected: (message) => dispatch({ type: 'SLUG_REJECTED', message }),
        onFailed: () => dispatch({ type: 'SUBMIT_FAILED' }),
      })
    }
  }

  const handleDelete = async () => {
    dispatch({ type: 'DELETE_CLOSED' })
    await softDeleteSkill(skill.id)
    trackSkillEvent('skill_deleted', {})
    onClose()
  }

  return (
    <div className={cn('h-full bg-sidebar', panelFieldSurfaceClass)}>
      <DetailPanel title={state.editing ? t`Edit Skill` : skillDisplayName(skill)} onClose={close}>
        {state.editing ? (
          <SkillForm
            key={`edit:${skill.id}`}
            mode="edit"
            initialValues={values}
            onCancel={leaveEdit}
            onSubmit={handleSave}
            onDirtyChange={(dirty) => dispatch({ type: 'DIRTY_CHANGED', dirty })}
            onSlugChange={() => dispatch({ type: 'SLUG_CHANGED' })}
            slugError={state.slugError}
            submitError={state.submitError}
          />
        ) : (
          <SkillForm
            // Keyed on the content too, so a change saved elsewhere replaces what is shown before Delete can act on it.
            key={`view:${skill.id}:${JSON.stringify(values)}`}
            mode="edit"
            readOnly
            allowUnchanged
            initialValues={values}
            onCancel={onClose}
            onSubmit={() => dispatch({ type: 'DELETE_OPENED' })}
            footerExtra={
              <Button variant="outline" onClick={() => dispatch({ type: 'EDIT' })}>
                <Trans>Edit</Trans>
              </Button>
            }
            labels={{ submit: t`Delete`, submitting: t`Deleting…` }}
          />
        )}
      </DetailPanel>
      <ConfirmSkillDelete
        open={state.isDeleteOpen}
        skillName={skillDisplayName(skill)}
        dependentCount={findDependents(skill.name, skills).length}
        onConfirm={() => {
          handleDelete().catch((error: unknown) => console.error('Failed to delete skill', error))
        }}
        onCancel={() => dispatch({ type: 'DELETE_CLOSED' })}
      />
      <DiscardCreateDialog
        open={state.discardTo !== null}
        onOpenChange={(open) => !open && dispatch({ type: 'DISCARD_CLOSED' })}
        title={t`Leave without saving?`}
        description={t`Your changes won't be saved.`}
        onConfirm={confirmDiscard}
      />
    </div>
  )
}
