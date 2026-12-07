/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useReducer } from 'react'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import { panelFieldSurfaceClass } from '@/components/ui/modal-styles'
import { cn } from '@/lib/utils'
import type { PendingSkillChange, SkillChange } from './skill-change'
import { ConfirmSkillDelete } from './confirm-skill-delete'
import { SkillForm, type SkillFormValues } from './skill-form'

/** The proposal as the form shows it: for an update, the skill as it would be saved; for a delete, as it is saved. */
const proposedValues = (change: SkillChange): SkillFormValues => {
  if (change.kind === 'update') {
    return { name: change.rename?.to ?? change.name, ...change.after }
  }
  const { name, label, description, instruction } = change
  return { name, label, description, instruction }
}

/**
 * The proposal in the same form Settings uses to add and edit a skill. Cancel denies the change and the submit button approves it.
 * A create is editable at once, so the user can fix a word or a slug before the agent's text is stored; a slug that is
 * taken is reported beside the field rather than after approving. A delete is the form read-only, and pressing Delete asks the question Settings asks before approving. An update starts
 * read-only with the changed fields shown as word diffs, and Edit unlocks it.
 */
/**
 * How long a newly shown proposal ignores its submit button. Answering one change opens the next in the same place,
 * so without it the second click of a double-click (or a repeated Enter) would approve a change the user never read.
 */
export const approvalArmDelayMs = 500

type ProposalState = {
  /** False until {@link approvalArmDelayMs} has passed since the proposal was shown. */
  armed: boolean
  editing: boolean
  confirmingDelete: boolean
  slugError: string | null
  /** The slug as the form now shows it, so a rename the user types is warned about like one the agent proposed. */
  slug: string
}

type ProposalAction =
  | { type: 'ARMED' }
  | { type: 'EDIT' }
  | { type: 'CONFIRM_DELETE'; open: boolean }
  | { type: 'SLUG_ERROR'; message: string | null }
  | { type: 'SLUG_CHANGED'; slug: string }

const proposalReducer = (state: ProposalState, action: ProposalAction): ProposalState => {
  switch (action.type) {
    case 'ARMED':
      return { ...state, armed: true }
    case 'EDIT':
      return { ...state, editing: true }
    case 'CONFIRM_DELETE':
      return { ...state, confirmingDelete: action.open }
    case 'SLUG_ERROR':
      return { ...state, slugError: action.message }
    case 'SLUG_CHANGED':
      return { ...state, slug: action.slug, slugError: null }
  }
}

const ProposalForm = ({ pending }: { pending: PendingSkillChange }) => {
  const { t } = useLingui()
  const { change, decide, validate } = pending
  const [{ armed, editing, confirmingDelete, slugError, slug }, dispatch] = useReducer(
    proposalReducer,
    change,
    (initial) => ({
      armed: false,
      editing: false,
      confirmingDelete: false,
      slugError: null,
      slug: proposedValues(initial).name,
    }),
  )
  const renameDependents = change.kind === 'update' && slug !== change.name ? change.dependents : []
  const dependentList = renameDependents.map((name) => `/${name}`).join(', ')
  useEffect(() => {
    const timer = setTimeout(() => dispatch({ type: 'ARMED' }), approvalArmDelayMs)
    return () => clearTimeout(timer)
  }, [])
  const readOnly = change.kind === 'delete' || (change.kind === 'update' && !editing)

  const handleSubmit = async (edited: SkillFormValues) => {
    if (change.kind === 'delete') {
      dispatch({ type: 'CONFIRM_DELETE', open: true })
      return
    }
    if (readOnly) {
      decide('approved')
      return
    }
    const message = await validate?.(edited)
    if (message) {
      dispatch({ type: 'SLUG_ERROR', message })
      return
    }
    decide('approved', edited)
  }

  return (
    <>
      {renameDependents.length > 0 && (
        <p className="text-[length:var(--font-size-sm)]">
          <Plural
            value={renameDependents.length}
            one={`Another skill mentions /${change.name} and will need updating: ${dependentList}`}
            other={`These skills mention /${change.name} and will need updating: ${dependentList}`}
          />
        </p>
      )}
      <SkillForm
        allowUnchanged
        readOnly={readOnly}
        diffFrom={change.kind === 'update' ? { name: change.name, ...change.before } : undefined}
        footerExtra={
          change.kind === 'update' && readOnly ? (
            <Button variant="outline" onClick={() => dispatch({ type: 'EDIT' })}>
              <Trans>Edit</Trans>
            </Button>
          ) : undefined
        }
        mode={change.kind === 'create' ? 'create' : 'edit'}
        initialValues={proposedValues(change)}
        onCancel={() => decide('denied')}
        onSubmit={handleSubmit}
        onSlugChange={(next) => dispatch({ type: 'SLUG_CHANGED', slug: next })}
        slugError={slugError}
        submitDisabled={!armed}
        labels={change.kind === 'delete' ? { submit: t`Delete`, submitting: t`Deleting…` } : undefined}
      />
      {change.kind === 'delete' && (
        // The same warning Settings shows; confirming it is the approval.
        <ConfirmSkillDelete
          open={confirmingDelete}
          skillName={change.label}
          dependentCount={change.dependents.length}
          onConfirm={() => {
            dispatch({ type: 'CONFIRM_DELETE', open: false })
            decide('approved')
          }}
          onCancel={() => dispatch({ type: 'CONFIRM_DELETE', open: false })}
        />
      )}
    </>
  )
}

/** What the change affects, then the proposal in the form. */
const SkillChangeForm = ({ pending }: { pending: PendingSkillChange }) => {
  const { change } = pending

  return (
    <>
      {change.kind === 'delete' && (
        <>
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>It is removed from your library on every device that syncs.</Trans>
          </p>
          {change.dependents.length > 0 && (
            <p className="text-[length:var(--font-size-sm)]">
              <Trans>Still mentioned by: {change.dependents.map((name) => `/${name}`).join(', ')}</Trans>
            </p>
          )}
        </>
      )}
      <ProposalForm pending={pending} />
    </>
  )
}

/**
 * The skill change the agent is waiting on, as the same form Settings uses, in the content view beside the chat.
 * Closing the panel leaves the change pending: the card above the composer can reopen it, and Cancel settles it.
 * The host keys it per pending entry, so the next queued change never inherits this one's fields.
 */
export const SkillChangePanel = ({ pending, onClose }: { pending: PendingSkillChange; onClose: () => void }) => {
  const { t } = useLingui()
  const { change } = pending
  const titles: Record<SkillChange['kind'], string> = {
    create: t`Create Skill`,
    update: change.kind === 'update' && change.rename ? t`Rename Skill` : t`Update Skill`,
    delete: t`Delete Skill`,
  }

  return (
    // The same surface the Settings detail panel sits on.
    <div className={cn('h-full bg-sidebar', panelFieldSurfaceClass)}>
      <DetailPanel title={titles[change.kind]} onClose={onClose}>
        <SkillChangeForm pending={pending} />
      </DetailPanel>
    </div>
  )
}
