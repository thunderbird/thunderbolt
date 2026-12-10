/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { useCallback, useMemo, useReducer } from 'react'

import { DetailPanel, DetailPanelSurface } from '@/components/detail-panel'
import { isContractSkillId, officeSkillManual } from '@/defaults/skills'
import { useAsyncAttempt } from '@/hooks/use-async-attempt'
import { useConsumeNavState } from '@/hooks/use-consume-nav-state'
import { useEntityActionIntent } from '@/search/actions/use-entity-action-intent'
import { DeleteSkillDialog } from './delete-skill-dialog'
import { DependentsDialog } from './dependents-dialog'
import { DiscardCreateDialog } from './discard-create-dialog'
import { skillDisplayName } from './display'
import { findDependents } from './find-dependents'
import { SkillDetail } from './skill-detail'
import { SkillForm, type SkillFormValues } from './skill-form'
import { handleSkillSaveError, skillSaveFailedMessage, useCreateSkillTracked } from './skill-save'
import { initialSkillsViewState, skillsViewReducer, type LeaveIntent } from './skills-view-state'
import { SkillsList } from './skills-list'
import { trackSkillEvent } from './telemetry'
import { unshadowedOrgSkills } from './org-skills'
import { useEnabledSkills, useLibrarySkills, useOrgSkills, usePinnedSkills } from './use-skills'

export const SkillsView = () => {
  const { t } = useLingui()
  const { skills, isLoading: isLibraryLoading, updateSkill, softDeleteSkill } = useLibrarySkills()
  const createSkillTracked = useCreateSkillTracked()
  // Pinning is managed entirely from the chat composer; we only read
  // `pinnedSet` here to auto-unpin on disable (a disabled skill can't be
  // summoned from the chat pinned bar, so keeping its slot would waste
  // one of the 10 available).
  const { pinnedSet, togglePin } = usePinnedSkills()
  const { isEnabled, setEnabled } = useEnabledSkills()
  // The organization's skills are read-only here. A member's own skill with the same slug or name wins.
  const { orgSkills: allOrgSkills, orgSkillIds, isLoading: isOrgLoading } = useOrgSkills()
  const orgSkills = useMemo(() => unshadowedOrgSkills(skills, allOrgSkills), [skills, allOrgSkills])

  const submission = useAsyncAttempt()
  const [state, dispatch] = useReducer(skillsViewReducer, initialSkillsViewState)
  const {
    mode,
    activeId,
    panelView,
    isDirty,
    resetSignal,
    pendingLeave,
    pendingDelete,
    pendingDependents,
    slugError,
    submitError,
  } = state
  // The one place an edit of an org skill becomes its read-only detail, for every path that asks
  // (a deep link, the palette, a leave). It runs during render, so no form ever mounts for one, and
  // it also catches a deep link that lands before the org skills have loaded.
  if (mode === 'edit' && activeId !== null && orgSkillIds.has(activeId)) {
    dispatch({ type: 'EDIT_TARGET_READ_ONLY' })
  }

  // Route-state deep links retained for settings integrations.
  // `editSkill` selects an existing skill; `startEditSkill` lands directly in
  // its edit form, except contract and org skills remain on read-only detail.
  // Composer create/edit actions use route-preserving CreateItemContext.
  useConsumeNavState('editSkill', (id) => {
    submission.cancel()
    dispatch({ type: 'SELECT_SKILL', id })
  })
  useConsumeNavState('startEditSkill', (id) => {
    submission.cancel()
    dispatch({ type: 'START_EDIT', id })
  })

  // No first-skill fallback: the detail panel only opens when the user
  // explicitly selects a skill (or a deep link does), matching the
  // slide-in-from-the-right behavior. `undefined` means "nothing selected".
  const activeSkill = skills.find((s) => s.id === activeId) ?? orgSkills.find((s) => s.id === activeId)

  // Disabling a pinned skill auto-unpins it so no inert chip remains.
  const disableSkill = useCallback(
    async (id: string) => {
      await setEnabled(id, false)
      if (pinnedSet.has(id)) {
        await togglePin(id)
      }
    },
    [setEnabled, pinnedSet, togglePin],
  )

  const toggleEnabled = useCallback(
    async (id: string, next: boolean) => {
      if (!next) {
        const target = skills.find((s) => s.id === id)
        const dependents = target ? findDependents(target.name, skills) : []
        if (target && dependents.length > 0) {
          dispatch({ type: 'OPEN_DEPENDENTS', payload: { action: 'disable', skill: target, dependents } })
          return
        }
        await disableSkill(id)
        return
      }
      await setEnabled(id, next)
    },
    [setEnabled, disableSkill, skills],
  )

  // Fire-and-forget from the row's perspective, but a failed DB write must
  // not vanish silently — surface it in the console instead of dropping the
  // rejected promise on the floor.
  const handleToggleEnabled = useCallback(
    (id: string, next: boolean) => {
      toggleEnabled(id, next).catch((error: unknown) => {
        console.error('Failed to toggle skill enabled state', error)
      })
    },
    [toggleEnabled],
  )

  const requestLeave = useCallback(
    (leave: LeaveIntent) => {
      if ((mode === 'create' || mode === 'edit') && isDirty) {
        dispatch({ type: 'REQUEST_LEAVE', leave })
      } else {
        submission.cancel()
        dispatch({ type: 'PERFORM_LEAVE', leave })
      }
    },
    [mode, isDirty, submission],
  )

  const onSelectSkill = (id: string) => {
    if (mode === 'detail') {
      dispatch({ type: 'SELECT_SKILL', id })
    } else {
      requestLeave({ type: 'select', id })
    }
  }

  const onConfirmDiscard = () => {
    if (pendingLeave) {
      submission.cancel()
      dispatch({ type: 'PERFORM_LEAVE', leave: pendingLeave })
    }
  }

  // Edit/create always route through `requestLeave`: from a clean state it
  // performs the leave immediately (opening the form), and from a dirty form
  // it parks the intent behind the discard dialog — never a silent dead click.
  const onEdit = (id: string) => requestLeave({ type: 'edit', id })

  const onCreate = () => requestLeave({ type: 'create' })

  const onDelete = (id: string) => {
    const target = skills.find((s) => s.id === id)
    if (!target) {
      return
    }
    const dependents = findDependents(target.name, skills)
    if (dependents.length > 0) {
      dispatch({ type: 'OPEN_DEPENDENTS', payload: { action: 'delete', skill: target, dependents } })
    } else {
      dispatch({ type: 'OPEN_DELETE', skill: target })
    }
  }

  // Palette (Cmd+K) create/edit/remove intents arrive as one-shot router
  // state. Remove routes through `onDelete` so the dependents-aware confirm
  // is preserved (THU-768). Coexists with the `editSkill`/`startEditSkill`
  // deep links above under its own `skillsAction` state key.
  useEntityActionIntent('skill', {
    onCreate,
    onEdit: (id) => onEdit(id),
    onRemove: (id) => onDelete(id),
  })

  // `softDeleteSkill` already nulls `pinnedOrder` in the same write, so no
  // explicit unpin call is needed here — that would be a redundant write on
  // the tombstone row.
  const removeSkill = useCallback(
    async (id: string) => {
      await softDeleteSkill(id)
      trackSkillEvent('skill_deleted', {})
    },
    [softDeleteSkill],
  )

  const confirmPendingDependents = () => {
    if (!pendingDependents) {
      return
    }
    const { action, skill } = pendingDependents
    dispatch({ type: 'CLOSE_DEPENDENTS' })
    // The dialog is already closed, so a failed write can't be shown there —
    // but it must not vanish as a dropped rejection either.
    const run = action === 'disable' ? disableSkill(skill.id) : removeSkill(skill.id)
    run.catch((error: unknown) => {
      console.error(`Failed to ${action} skill`, error)
    })
  }

  const handleSubmit = async (values: SkillFormValues) => {
    const attempt = submission.begin()
    if (!attempt) {
      return
    }
    try {
      if (mode === 'create') {
        const created = await createSkillTracked(values)
        if (attempt.isCurrent()) {
          dispatch({ type: 'SUBMIT_SUCCESS', activeId: created.id })
        }
      } else if (activeSkill) {
        const renamed = values.name !== activeSkill.name
        await updateSkill({ id: activeSkill.id, patch: values })
        trackSkillEvent('skill_edited', { renamed })
        if (attempt.isCurrent()) {
          dispatch({ type: 'SUBMIT_SUCCESS', activeId: activeSkill.id })
        }
      }
    } catch (error) {
      // Unexpected persistence failure: the form stays open with the user's
      // input intact — tell them why nothing happened instead of failing
      // silently as an unhandled rejection.
      if (!attempt.isCurrent()) {
        return
      }
      handleSkillSaveError(error, {
        onSlugRejected: (message) => dispatch({ type: 'SLUG_REJECTED', message }),
        onFailed: () => dispatch({ type: 'SUBMIT_FAILED', message: skillSaveFailedMessage }),
      })
    } finally {
      attempt.finish()
    }
  }

  // Wiring shared by the create and edit forms — one source so the two
  // renders can't drift.
  const sharedFormProps = {
    onCancel: () => requestLeave({ type: 'cancel' }),
    onSubmit: handleSubmit,
    onDirtyChange: (dirty: boolean) => dispatch({ type: 'DIRTY_CHANGED', dirty }),
    onSlugChange: () => dispatch({ type: 'CLEAR_SLUG_ERROR' }),
    resetSignal,
    slugError,
    submitError,
  }

  const createForm = (
    // The panel's close X behaves as Cancel, including the dirty guard.
    <DetailPanel title={t`Create Skill`} onClose={sharedFormProps.onCancel}>
      <SkillForm key="create" mode="create" {...sharedFormProps} />
    </DetailPanel>
  )

  /** Why a skill can't be changed here: the organization provides it, or it ships with the app. */
  const readOnlyReason = (id: string) => {
    if (orgSkillIds.has(id)) {
      return 'organization'
    }
    return isContractSkillId(id) ? 'built-in' : false
  }

  const renderPanel = () => {
    if (mode === 'create') {
      return createForm
    }
    if (!activeSkill) {
      return null
    }
    if (mode === 'detail') {
      return (
        <SkillDetail
          name={skillDisplayName(activeSkill)}
          description={activeSkill.description}
          instruction={activeSkill.instruction}
          officeManual={officeSkillManual(activeSkill.id)}
          readOnly={readOnlyReason(activeSkill.id)}
          onEdit={() => onEdit(activeSkill.id)}
          onDelete={() => onDelete(activeSkill.id)}
          onClose={() => dispatch({ type: 'BACK_TO_LIST' })}
        />
      )
    }
    return (
      <DetailPanel title={t`Edit Skill`} onClose={sharedFormProps.onCancel}>
        <SkillForm
          key={`edit:${activeSkill.id}`}
          mode="edit"
          initialValues={{
            name: activeSkill.name,
            // Legacy rows without a label get a Title Case suggestion so the
            // required Name field doesn't start empty.
            label: skillDisplayName(activeSkill),
            description: activeSkill.description,
            instruction: activeSkill.instruction,
          }}
          {...sharedFormProps}
        />
      </DetailPanel>
    )
  }

  const panel = renderPanel()
  const panelOpen = panelView === 'panel' && panel !== null
  const closePanel = () => {
    if (mode === 'detail') {
      dispatch({ type: 'BACK_TO_LIST' })
      return
    }
    requestLeave({ type: 'cancel' })
  }

  return (
    <div className="relative flex h-full">
      <div className="min-w-0 flex-1 overflow-hidden">
        <SkillsList
          skills={skills}
          orgSkills={orgSkills}
          isLoaded={!isLibraryLoading && !isOrgLoading}
          activeSkillId={panelOpen && mode === 'detail' && activeSkill ? activeSkill.id : null}
          isEnabled={isEnabled}
          onToggleEnabled={handleToggleEnabled}
          onCreate={onCreate}
          onSelectSkill={onSelectSkill}
          onEditSkill={onEdit}
          onDeleteSkill={onDelete}
        />
      </div>
      <DetailPanelSurface open={panelOpen} onClose={closePanel}>
        {panel}
      </DetailPanelSurface>
      {pendingDependents && (
        <DependentsDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              dispatch({ type: 'CLOSE_DEPENDENTS' })
            }
          }}
          action={pendingDependents.action}
          targetName={skillDisplayName(pendingDependents.skill)}
          dependents={pendingDependents.dependents}
          onConfirm={confirmPendingDependents}
        />
      )}
      {pendingDelete && (
        <DeleteSkillDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              dispatch({ type: 'CLOSE_DELETE' })
            }
          }}
          onConfirm={() => {
            // The dialog closes immediately; a failed delete still surfaces
            // in the console rather than as a dropped rejection.
            removeSkill(pendingDelete.id).catch((error: unknown) => {
              console.error('Failed to delete skill', error)
            })
            dispatch({ type: 'CLOSE_DELETE' })
          }}
          skillName={skillDisplayName(pendingDelete)}
        />
      )}
      <DiscardCreateDialog
        open={pendingLeave !== null}
        onOpenChange={(open) => {
          if (!open) {
            dispatch({ type: 'CANCEL_DISCARD' })
          }
        }}
        onConfirm={onConfirmDiscard}
        title={mode === 'edit' ? t`Leave without saving?` : t`Leave without creating?`}
        description={mode === 'edit' ? t`Your changes won't be saved.` : t`You'll lose what you've added so far.`}
      />
    </div>
  )
}
